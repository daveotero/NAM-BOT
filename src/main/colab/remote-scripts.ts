// Python cells NAM-BOT runs in the Colab kernel. Values are embedded as JSON literals,
// which are valid Python string/list literals for the ASCII-safe values used here.

export const REMOTE_PROBE_PREFIX = 'NAM_BOT_COLAB_PROBE='
export const REMOTE_INSTALL_PREFIX = 'NAM_BOT_COLAB_INSTALL='
export const DEFAULT_NAM_PACKAGE_SPEC = 'neural-amp-modeler'

function py(value: unknown): string {
  return JSON.stringify(value)
}

// Streams a child process's raw bytes (keeping tqdm's carriage returns) to the cell output.
const STREAM_HELPER = `
import os, subprocess, sys, signal

def _nam_bot_stream(argv, cwd=None, log_path=None, env=None):
    child_env = dict(os.environ)
    child_env.update({"PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8", "FORCE_COLOR": "0", "TERM": "xterm-256color", "COLUMNS": "120"})
    if env:
        child_env.update(env)
    proc = subprocess.Popen(argv, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=child_env)
    log_file = open(log_path, "ab", buffering=0) if log_path else None
    try:
        while True:
            try:
                chunk = os.read(proc.stdout.fileno(), 8192)
            except KeyboardInterrupt:
                proc.send_signal(signal.SIGINT)
                continue
            if not chunk:
                break
            if log_file:
                log_file.write(chunk)
            sys.stdout.write(chunk.decode("utf-8", errors="replace"))
            sys.stdout.flush()
        return proc.wait()
    finally:
        if log_file:
            log_file.close()
`

export function buildProbeCell(): string {
  return `
import json, platform, subprocess, sys
payload = {"python": sys.version.split()[0], "platform": platform.platform()}
try:
    import torch
    payload["torch"] = torch.__version__
    payload["cuda"] = bool(torch.cuda.is_available())
    payload["device"] = torch.cuda.get_device_name(0) if torch.cuda.is_available() else None
except Exception as error:
    payload["torchError"] = str(error)
try:
    payload["nvidiaSmi"] = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"], capture_output=True, text=True, timeout=20).stdout.strip()
except Exception as error:
    payload["nvidiaSmi"] = "unavailable: " + str(error)
print(${py(REMOTE_PROBE_PREFIX)} + json.dumps(payload), flush=True)
`
}

// Installs NAM, then refuses known-compromised Lightning releases before anything imports them.
export function buildInstallCell(packageSpec: string = DEFAULT_NAM_PACKAGE_SPEC): string {
  return `${STREAM_HELPER}
import json
from importlib.metadata import PackageNotFoundError, version
code = _nam_bot_stream([sys.executable, "-m", "pip", "install", "--progress-bar", "off", ${py(packageSpec)}])
if code != 0:
    raise RuntimeError("pip install failed with exit code " + str(code))
packages = {}
for name in ("neural-amp-modeler", "lightning", "pytorch-lightning", "torch"):
    try:
        packages[name] = version(name)
    except PackageNotFoundError:
        packages[name] = None
blocked = [name for name in ("lightning", "pytorch-lightning") if packages.get(name) in ("2.6.2", "2.6.3")]
print(${py(REMOTE_INSTALL_PREFIX)} + json.dumps({"packages": packages, "blocked": blocked}), flush=True)
if blocked:
    raise RuntimeError("Compromised Lightning release installed: " + ", ".join(blocked))
`
}

export interface TrainingCellArgs {
  workspaceDir: string
  launcherPath: string
  dataConfigPath: string
  modelConfigPath: string
  learningConfigPath: string
  outputRootDir: string
  noShow: boolean
  noPlots: boolean
  logPath: string
  exitCodePath: string
}

export function buildTrainingArgv(args: TrainingCellArgs): string[] {
  const argv = [args.launcherPath, args.dataConfigPath, args.modelConfigPath, args.learningConfigPath, args.outputRootDir]
  if (args.noShow) argv.push('--no-show')
  if (args.noPlots) argv.push('--no-plots')
  return argv
}

// Runs NAM-BOT's launcher in a busy kernel cell (Colab treats a busy kernel as activity),
// tees output to a log for reconnects, and records the exit code for completion detection.
export function buildTrainingCell(args: TrainingCellArgs): string {
  return `${STREAM_HELPER}
_nam_bot_code = None
try:
    _nam_bot_code = _nam_bot_stream([sys.executable] + ${py(buildTrainingArgv(args))}, cwd=${py(args.workspaceDir)}, log_path=${py(args.logPath)})
finally:
    with open(${py(args.exitCodePath)}, "w") as _nam_bot_exit:
        _nam_bot_exit.write(str(_nam_bot_code if _nam_bot_code is not None else -1))
print("\\nNAM-BOT: remote trainer exited with code " + str(_nam_bot_code), flush=True)
`
}

// Plain nam-full with none of NAM-BOT's callbacks, for measuring their overhead.
export function buildStockLauncherScript(): string {
  return `
import sys
from importlib.metadata import distribution

if __name__ == "__main__":
    entry = next(entry for entry in distribution("neural-amp-modeler").entry_points
                 if entry.group == "console_scripts" and entry.name == "nam-full")
    sys.argv[0] = "nam-full"
    sys.exit(entry.load()())
`
}

// Side process for benchmarks: samples nvidia-smi every few seconds and timestamps each new
// ESR-history line (one per validated epoch). Stops when the trainer writes its exit code.
export function buildMonitorScript(): string {
  return `
import json, os, subprocess, sys, time
esr_path, gpu_path, epochs_path, stop_path, interval = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], float(sys.argv[5])
query = "utilization.gpu,utilization.memory,memory.used,memory.total,power.draw,name"
seen = 0
last_sample = 0.0
with open(gpu_path, "a") as gpu, open(epochs_path, "a") as epochs:
    epochs.write(json.dumps({"line": 0, "t": time.time()}) + "\\n")
    epochs.flush()
    while not os.path.exists(stop_path):
        now = time.time()
        if now - last_sample >= interval:
            last_sample = now
            try:
                out = subprocess.run(["nvidia-smi", "--query-gpu=" + query, "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=10).stdout.strip()
                gpu.write("%.2f,%s\\n" % (now, out))
                gpu.flush()
            except Exception as error:
                gpu.write("%.2f,error,%s\\n" % (now, error))
        try:
            with open(esr_path) as source:
                count = sum(1 for line in source if line.strip())
        except FileNotFoundError:
            count = 0
        while seen < count:
            seen += 1
            epochs.write(json.dumps({"line": seen, "t": now}) + "\\n")
            epochs.flush()
        time.sleep(0.25)
`
}

export function buildStartMonitorCell(args: { monitorPath: string; esrPath: string; gpuPath: string; epochsPath: string; stopPath: string; intervalSeconds: number }): string {
  return `
import subprocess, sys
subprocess.Popen([sys.executable, ${py(args.monitorPath)}, ${py(args.esrPath)}, ${py(args.gpuPath)}, ${py(args.epochsPath)}, ${py(args.stopPath)}, ${py(String(args.intervalSeconds))}],
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
print("monitor started", flush=True)
`
}

export function parsePrefixedJson(output: string, prefix: string): Record<string, unknown> | null {
  const line = output.split(/\r?\n/).find((entry) => entry.trim().startsWith(prefix))
  if (!line) {
    return null
  }
  try {
    const value: unknown = JSON.parse(line.trim().slice(prefix.length))
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null
  } catch {
    return null
  }
}
