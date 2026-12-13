// Python cells NAM-BOT runs in the Colab kernel. Values are embedded as JSON literals,
// which are valid Python string/list literals for the ASCII-safe values used here.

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
