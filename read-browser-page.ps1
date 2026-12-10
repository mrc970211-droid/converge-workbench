$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$payload=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())) | ConvertFrom-Json
$expected=[uri]$payload.url
$limit=[int]$payload.limit
$element=[Windows.Automation.AutomationElement]
$types=[Windows.Automation.ControlType]
$scope=[Windows.Automation.TreeScope]
$vp=[Windows.Automation.ValuePattern]
$pc=[Windows.Automation.PropertyCondition]
$walker=[Windows.Automation.TreeWalker]::ControlViewWalker
$visible=$pc::new($element::IsOffscreenProperty,$false)
$windows=$pc::new($element::ClassNameProperty,'Chrome_WidgetWin_1')
$address=[Windows.Automation.AndCondition]::new($visible,$pc::new($element::ControlTypeProperty,$types::Edit),$pc::new($element::AutomationIdProperty,'view_1017'))
$document=[Windows.Automation.AndCondition]::new($visible,$pc::new($element::ControlTypeProperty,$types::Document))
$rows=[Windows.Automation.AndCondition]::new($visible,[Windows.Automation.OrCondition]::new(
    $pc::new($element::ControlTypeProperty,$types::DataItem),$pc::new($element::LocalizedControlTypeProperty,'row')))
$labels=[Windows.Automation.AndCondition]::new($visible,[Windows.Automation.OrCondition]::new(
    $pc::new($element::ControlTypeProperty,$types::Text),$pc::new($element::ControlTypeProperty,$types::Hyperlink),$pc::new($element::ControlTypeProperty,$types::DataItem)))
$checkbox=$pc::new($element::ControlTypeProperty,$types::CheckBox)
$password=$pc::new($element::IsPasswordProperty,$true)

function GetAddress($win){
    foreach($box in $win.FindAll($scope::Descendants,$address)){
        $ancestor=$walker.GetParent($box)
        $native=$false
        while($ancestor -and !$ancestor.Equals($win)){
            $control=$ancestor.Current.ControlType
            if($control -eq $types::Document){break}
            if($control -eq $types::ToolBar){$native=$true;break}
            $ancestor=$walker.GetParent($ancestor)
        }
        if(!$native){continue}
        $value=$null
        if($box.TryGetCurrentPattern($vp::Pattern,[ref]$value)){
            $url=[string]$value.Current.Value
            if($url -notmatch '^https?://'){$url=$expected.Scheme+'://'+$url}
            try{return [uri]$url}catch{return}
        }
    }
}
function SamePage($actual){
    if(!$actual -or $actual.Scheme -cne $expected.Scheme -or $actual.Host -cne $expected.Host -or $actual.Port -ne $expected.Port -or $actual.UserInfo){return $false}
    return $actual.AbsolutePath.TrimEnd('/') -ceq $expected.AbsolutePath.TrimEnd('/') -and
        [uri]::UnescapeDataString($actual.Fragment) -ceq [uri]::UnescapeDataString($expected.Fragment) -and
        $actual.Query -ceq $expected.Query
}
function GetLabels($area,$max){
    $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach($item in $area.FindAll($scope::Descendants,$labels)){
        if($item.Current.IsPassword){continue}
        if($item.Current.ControlType -eq $types::DataItem -and $item.FindFirst($scope::Descendants,$checkbox)){continue}
        $text=([string]$item.Current.Name).Trim()
        if(!$text){continue}
        if($text.Length -gt 240){$text=$text.Substring(0,240)}
        if($seen.Add($text)){$text}
        if($seen.Count -ge $max){break}
    }
}
function WriteResult($data){
    ConvertTo-Json -InputObject $data -Depth 5 -Compress
}
$deadline=[DateTime]::UtcNow.AddSeconds(18)
$sawLogin=$false
$sawPage=$false
do {
    foreach($win in $element::RootElement.FindAll($scope::Children,$windows)){
        try{
            if($win.Current.IsOffscreen){continue}
            $process=Get-Process -Id $win.Current.ProcessId -ErrorAction SilentlyContinue
            if($process.ProcessName -notin @('msedge','chrome')){continue}
            $url=GetAddress $win
            if($url -and $url.Host -eq 'accounts.google.com'){$sawLogin=$true}
            if(!(SamePage $url)){continue}
            $sawPage=$true
            $page=$win.FindFirst($scope::Descendants,$document)
            if(!$page){continue}
            $pageValue=$null
            if($page.TryGetCurrentPattern($vp::Pattern,[ref]$pageValue)){
                $documentUrl=[string]$pageValue.Current.Value
                if($documentUrl -match '^https?://' -and !(SamePage ([uri]$documentUrl))){continue}
            }
            if($page.FindFirst($scope::Descendants,$password)){continue}
            $list=@()
            foreach($row in $page.FindAll($scope::Descendants,$rows)){
                if($row.Current.LocalizedControlType -notin @('row','行','列') -and $row.FindAll($scope::Children,$rows).Count -lt 2){continue}
                $text=@(GetLabels $row 6)
                if($text.Count -lt 2){continue}
                $list+=@{text=$text}
                if($list.Count -ge $limit){break}
            }
            if($list.Count -and (SamePage (GetAddress $win))){
                WriteResult @{status='ok';rows=$list;visible_only=$true}
                return
            }
        } catch [Windows.Automation.ElementNotAvailableException] {}
    }
    Start-Sleep -Milliseconds 350
} while ([DateTime]::UtcNow -lt $deadline)
if($sawPage){WriteResult @{status='no_visible_rows';rows=@();visible_only=$true}}
elseif($sawLogin){WriteResult @{status='sign_in_required';rows=@();visible_only=$true}}
else{WriteResult @{status='page_unavailable';rows=@();visible_only=$true}}
