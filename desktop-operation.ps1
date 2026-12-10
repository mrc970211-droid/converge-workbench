$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class WorkbenchDesktopInput {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", SetLastError=true)] private static extern uint SendInput(uint count, Input[] values, int size);
    [StructLayout(LayoutKind.Sequential)] private struct Mouse { public int x,y; public uint data,flags,time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] private struct Key { public ushort vk,scan; public uint flags,time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] private struct Data { [FieldOffset(0)] public Mouse mouse; [FieldOffset(0)] public Key key; }
    [StructLayout(LayoutKind.Sequential)] private struct Input { public uint kind; public Data data; }
    private static Input MousePacket(uint flags, int x, int y, int amount) {
        return new Input { kind = 0, data = new Data { mouse = new Mouse { flags = flags, x = x, y = y, data = unchecked((uint)amount) } } };
    }
    public static bool PointAndAct(int x, int y, uint down, uint up, int wheel) {
        var move = MousePacket(0x8001, x, y, 0);
        var size = Marshal.SizeOf(typeof(Input));
        if (wheel != 0)
            return SendInput(2, new[] { move, MousePacket(0x800, 0, 0, wheel) }, size) == 2;
        if (SendInput(1, new[] { move }, size) != 1) return false;
        System.Threading.Thread.Sleep(35);
        if (SendInput(1, new[] { MousePacket(down, 0, 0, 0) }, size) != 1) return false;
        System.Threading.Thread.Sleep(45);
        return SendInput(1, new[] { MousePacket(up, 0, 0, 0) }, size) == 1;
    }
    public static bool TypeText(string text) {
        var events = new Input[text.Length * 2];
        for (var i = 0; i < text.Length; i++) {
            var key = new Key { scan = text[i], flags = 4 };
            events[i * 2] = new Input { kind = 1, data = new Data { key = key } };
            key.flags = 6;
            events[i * 2 + 1] = new Input { kind = 1, data = new Data { key = key } };
        }
        return SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Input))) == events.Length;
    }
}
'@
$payload=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine())) | ConvertFrom-Json
[void][WorkbenchDesktopInput]::SetProcessDPIAware()
$screen=[Windows.Forms.Screen]::PrimaryScreen.Bounds
$foreground=[WorkbenchDesktopInput]::GetForegroundWindow().ToInt64()
if(!$screen.Width -or !$screen.Height){throw 'No interactive display'}
if($payload.mode -eq 'capture'){
    $bitmap=[Drawing.Bitmap]::new($screen.Width,$screen.Height)
    $graphics=[Drawing.Graphics]::FromImage($bitmap)
    $preview=$null
    $stream=[IO.MemoryStream]::new()
    try{
        $graphics.CopyFromScreen($screen.Location,[Drawing.Point]::Empty,$screen.Size)
        $scale=[Math]::Min(1.0,1600.0/[Math]::Max($screen.Width,$screen.Height))
        $width=[Math]::Max(1,[int]($screen.Width*$scale))
        $height=[Math]::Max(1,[int]($screen.Height*$scale))
        $preview=[Drawing.Bitmap]::new($bitmap,$width,$height)
        $preview.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
        ConvertTo-Json -Compress -InputObject @{width=$width;height=$height;window_id=$foreground;png=[Convert]::ToBase64String($stream.ToArray())}
    }finally{
        $stream.Dispose()
        if($preview){$preview.Dispose()}
        $graphics.Dispose();$bitmap.Dispose()
    }
    return
}
if($payload.window_id -and [long]$payload.window_id -ne $foreground){
    ConvertTo-Json -Compress -InputObject @{status='window_changed'}
    return
}
if($payload.mode -eq 'click'){
    try{
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
        $point=[Windows.Point]::new($screen.Left+($screen.Width-1)*[int]$payload.x/1000,
            $screen.Top+($screen.Height-1)*[int]$payload.y/1000)
        $item=[Windows.Automation.AutomationElement]::FromPoint($point)
        $pattern=[Windows.Automation.InvokePattern]
        $walker=[Windows.Automation.TreeWalker]::ControlViewWalker
        for($level=0;$item -and $level -lt 3;$level++){
            $invoke=$null
            if($item.Current.IsEnabled -and $item.TryGetCurrentPattern($pattern::Pattern,[ref]$invoke)){
                $invoke.Invoke()
                ConvertTo-Json -Compress -InputObject @{status='input_sent'}
                return
            }
            $item=$walker.GetParent($item)
        }
    }catch [Windows.Automation.ElementNotAvailableException] {}
}
switch($payload.mode){
    {$_ -in @('click','double_click','right_click','scroll')}{
        $x=[int](65535*[int]$payload.x/1000);$y=[int](65535*[int]$payload.y/1000)
        if($payload.mode -eq 'scroll'){
            $amount=120*[int]$payload.steps
            if($payload.direction -eq 'down'){$amount*=-1}
            if(![WorkbenchDesktopInput]::PointAndAct($x,$y,0,0,$amount)){throw 'Mouse input was rejected'}
        }else{
            $down=if($payload.mode -eq 'right_click'){0x08}else{0x02}
            $up=$down*2
            $clicks=if($payload.mode -eq 'double_click'){2}else{1}
            for($i=0;$i -lt $clicks;$i++){
                if(![WorkbenchDesktopInput]::PointAndAct($x,$y,$down,$up,0)){throw 'Mouse input was rejected'}
                if($i+1 -lt $clicks){Start-Sleep -Milliseconds 65}
            }
        }
        break
    }
    'type_text'{
        if(![WorkbenchDesktopInput]::TypeText([string]$payload.text)){throw 'Input was rejected'}
        break
    }
    'press_key'{
        [Windows.Forms.SendKeys]::SendWait([string]$payload.sequence)
        break
    }
    default {throw 'Unsupported operation'}
}
ConvertTo-Json -Compress -InputObject @{status='input_sent'}
