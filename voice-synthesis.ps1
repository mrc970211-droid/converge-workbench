$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Speech
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
$speaker = [System.Speech.Synthesis.SpeechSynthesizer]::new()
$wave = [IO.MemoryStream]::new()
try {
  $local = $speaker.GetInstalledVoices() | Where-Object { $_.Enabled }
  $voice = $local | Where-Object { $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq $inputData.language } | Select-Object -First 1
  if ($voice) { $speaker.SelectVoice($voice.VoiceInfo.Name) }
  $speaker.SetOutputToWaveStream($wave)
  $speaker.Speak([string]$inputData.text)
  $speaker.SetOutputToNull()
  $bytes = $wave.ToArray()
  $output = [Console]::OpenStandardOutput()
  $output.Write($bytes,0,$bytes.Length)
  $output.Flush()
} finally {
  $speaker.Dispose()
  $wave.Dispose()
}
