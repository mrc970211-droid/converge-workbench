param(
  [switch]$Probe,
  [string]$WaveFile
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not $Probe -and [string]::IsNullOrEmpty($WaveFile)) {
  $assets = Join-Path $PSScriptRoot 'runtime\voice-asr'
  $node = Join-Path $PSScriptRoot 'runtime\node.exe'
  $worker = Join-Path $PSScriptRoot 'voice-recognition.mjs'
  $required = @(
    $node
    $worker
    (Join-Path $assets 'model.int8.onnx')
    (Join-Path $assets 'tokens.txt')
    (Join-Path $assets 'silero_vad.onnx')
    (Join-Path $assets 'node_modules\sherpa-onnx-node\package.json')
  )
  $missing = $required | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) }
  if (-not $missing) {
    & $node $worker
    exit $LASTEXITCODE
  }
}

Add-Type -AssemblyName System.Speech
$speechAssembly = [System.Speech.Recognition.SpeechRecognitionEngine].Assembly.Location

Add-Type -ReferencedAssemblies $speechAssembly -TypeDefinition @'
using System;
using System.IO;
using System.Linq;
using System.Speech.AudioFormat;
using System.Speech.Recognition;
using System.Text;
using System.Threading;

// SAPI asks for a length and position even when the PCM arrives over a pipe.
internal sealed class LivePcmStream : Stream {
    private readonly Stream input = Console.OpenStandardInput();
    private long position;

    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return false; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return long.MaxValue; } }
    public override long Position {
        get { return position; }
        set { Seek(value, SeekOrigin.Begin); }
    }
    public override int Read(byte[] buffer, int offset, int count) {
        // SAPI treats a short read as the end of a stream.
        int received = 0;
        while (received < count) {
            int part = input.Read(buffer, offset + received, count - received);
            if (part == 0) break;
            received += part;
        }
        position += received;
        return received;
    }
    public override long Seek(long offset, SeekOrigin origin) {
        if ((origin == SeekOrigin.Current && offset == 0) ||
            (origin == SeekOrigin.Begin && offset == position)) return position;
        throw new NotSupportedException("Live PCM is forward-only.");
    }
    public override void Flush() {}
    public override void SetLength(long value) { throw new NotSupportedException(); }
    public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    protected override void Dispose(bool disposing) {
        if (disposing) input.Dispose();
        base.Dispose(disposing);
    }
}

public static class WorkbenchVoiceRecognition {
    private static readonly object OutputLock = new object();

    private static void Emit(string kind, string text) {
        lock (OutputLock) {
            Console.WriteLine(kind + "\t" + Convert.ToBase64String(Encoding.UTF8.GetBytes(text ?? "")));
            Console.Out.Flush();
        }
    }

    public static int Run(bool probe, string waveFile) {
        var info = SpeechRecognitionEngine.InstalledRecognizers()
            .FirstOrDefault(item => item.Culture.Name == "zh-CN");
        if (info == null) {
            Emit("error", "language");
            return 1;
        }
        using (var engine = new SpeechRecognitionEngine(info)) {
            engine.LoadGrammar(new DictationGrammar());
            if (probe) {
                Emit("ready", info.Culture.Name);
                return 0;
            }
            if (String.IsNullOrEmpty(waveFile))
                engine.SetInputToAudioStream(new LivePcmStream(),
                    new SpeechAudioFormatInfo(16000, AudioBitsPerSample.Sixteen, AudioChannel.Mono));
            else engine.SetInputToWaveFile(waveFile);

            using (var completed = new ManualResetEvent(false)) {
                engine.EndSilenceTimeout = TimeSpan.FromMilliseconds(600);
                engine.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(850);
                engine.SpeechDetected += (sender, args) => Emit("speech", "");
                engine.SpeechHypothesized += (sender, args) => Emit("partial", args.Result.Text);
                engine.SpeechRecognized += (sender, args) => Emit("final", args.Result.Text);
                engine.SpeechRecognitionRejected += (sender, args) => Emit("rejected", "");
                engine.RecognizeCompleted += (sender, args) => {
                    if (args.Error != null) Emit("error", "recognition");
                    completed.Set();
                };

                Emit("ready", info.Culture.Name);
                engine.RecognizeAsync(RecognizeMode.Multiple);
                completed.WaitOne();
                return 0;
            }
        }
    }
}
'@

try {
  exit ([WorkbenchVoiceRecognition]::Run([bool]$Probe, $WaveFile))
} catch {
  [Console]::WriteLine("error`t"+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('recognition')))
  exit 1
}
