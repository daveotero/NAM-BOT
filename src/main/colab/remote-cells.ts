// The kernel cells the session engine runs, each tagged with a first-line marker so logs
// (and the fake Colab used in tests) can tell what a cell is for without parsing Python.
import type { ColabLatencyAnalysis } from '../types/colab'
import { buildInstallCell, buildTrainingCell, TrainingCellArgs } from './remote-scripts'

export const CELL_MARKER = '# NAM-BOT-CELL '
export const LATENCY_PREFIX = 'NAM_BOT_LATENCY_ANALYSIS='

export type CellInfo =
  | { kind: 'install'; packageSpec: string }
  | { kind: 'latency'; inputPath: string; outputPath: string }
  | { kind: 'training'; workspaceDir: string; logPath: string; exitCodePath: string; outputRootDir: string; resumeCheckpoint: string | null }
  | { kind: 'reset-job'; workspaceDir: string; wipeOutputs: boolean }
  | { kind: 'remove-job'; workspaceDir: string }

function py(value: unknown): string {
  return JSON.stringify(value)
}

function marked(info: CellInfo, body: string): string {
  return `${CELL_MARKER}${JSON.stringify(info)}\n${body}`
}

export function parseCellMarker(code: string): CellInfo | null {
  const first = code.split('\n', 1)[0]
  if (!first.startsWith(CELL_MARKER)) {
    return null
  }
  try {
    const value: unknown = JSON.parse(first.slice(CELL_MARKER.length))
    return isCellInfo(value) ? value : null
  } catch {
    return null
  }
}

function isCellInfo(value: unknown): value is CellInfo {
  return typeof value === 'object' && value !== null && 'kind' in value && typeof value.kind === 'string'
}

export function installCell(packageSpec: string): string {
  return marked({ kind: 'install', packageSpec }, buildInstallCell(packageSpec))
}

export function trainingCell(args: TrainingCellArgs, resumeCheckpoint: string | null): string {
  return marked({
    kind: 'training',
    workspaceDir: args.workspaceDir,
    logPath: args.logPath,
    exitCodePath: args.exitCodePath,
    outputRootDir: args.outputRootDir,
    resumeCheckpoint
  }, buildTrainingCell(args))
}

/** Clears what an earlier attempt of the same job left, so the trainer starts on a clean folder. */
export function resetJobCell(workspaceDir: string, wipeOutputs: boolean): string {
  return marked({ kind: 'reset-job', workspaceDir, wipeOutputs }, `
import os, shutil
_root = ${py(workspaceDir)}
for _name in ("train.log", "exit-code.txt", "esr-history.jsonl", "final-report-evidence.json"):
    try:
        os.remove(os.path.join(_root, _name))
    except FileNotFoundError:
        pass
shutil.rmtree(os.path.join(_root, "training-controls"), ignore_errors=True)
if ${wipeOutputs ? 'True' : 'False'}:
    shutil.rmtree(os.path.join(_root, "outputs"), ignore_errors=True)
os.makedirs(os.path.join(_root, "outputs"), exist_ok=True)
print("reset", flush=True)
`)
}

export function removeJobCell(workspaceDir: string): string {
  return marked({ kind: 'remove-job', workspaceDir }, `
import shutil
shutil.rmtree(${py(workspaceDir)}, ignore_errors=True)
print("removed", flush=True)
`)
}

/** NAM's own latency analyzer, the same script the local backend runs in the conda environment. */
export function latencyCell(inputPath: string, outputPath: string): string {
  return marked({ kind: 'latency', inputPath, outputPath }, `
import json
import traceback

def _nam_bot_latency():
    from nam.train import core
    input_path = ${py(inputPath)}
    output_path = ${py(outputPath)}

    def warning_payload(warnings):
        if warnings is None:
            return None
        return {
            "matchesLookahead": bool(getattr(warnings, "matches_lookahead", False)),
            "disagreementTooHigh": bool(getattr(warnings, "disagreement_too_high", False)),
        }

    input_version, strong_match = core._detect_input_version(input_path)
    try:
        latency = core._analyze_latency(None, input_version, input_path, output_path, silent=True, _override_suppress_plots=True)
    except TypeError:
        latency = core._analyze_latency(None, input_version, input_path, output_path, silent=True)
    calibration = getattr(latency, "calibration", None)
    recommended = getattr(calibration, "recommended", None)
    delays = getattr(calibration, "delays", []) or []
    return {
        "ok": recommended is not None,
        "recommendedLatency": int(recommended) if recommended is not None else None,
        "inputVersion": str(input_version),
        "strongInputMatch": bool(strong_match),
        "warnings": warning_payload(getattr(calibration, "warnings", None)),
        "delays": [int(delay) for delay in delays],
        "errorMessage": None if recommended is not None else "NAM did not detect a usable latency from the output audio.",
    }

try:
    _nam_bot_payload = _nam_bot_latency()
except Exception as error:
    _nam_bot_payload = {"ok": False, "recommendedLatency": None, "inputVersion": None, "strongInputMatch": None,
                        "warnings": None, "delays": [], "errorMessage": str(error) or traceback.format_exc()}
print(${py(LATENCY_PREFIX)} + json.dumps(_nam_bot_payload), flush=True)
`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseLatencyOutput(output: string): ColabLatencyAnalysis {
  const failed = (errorMessage: string): ColabLatencyAnalysis => ({
    ok: false, recommendedLatency: null, inputVersion: null, strongInputMatch: null, warnings: null, delays: [], errorMessage, output
  })
  const line = output.split(/\r?\n/).find((entry) => entry.trim().startsWith(LATENCY_PREFIX))
  if (!line) {
    return failed('The NAM latency analyzer did not report a result.')
  }
  let payload: unknown
  try {
    payload = JSON.parse(line.trim().slice(LATENCY_PREFIX.length))
  } catch {
    return failed('The NAM latency analyzer returned an unreadable result.')
  }
  if (!isRecord(payload)) {
    return failed('The NAM latency analyzer returned an unreadable result.')
  }
  const recommended = typeof payload.recommendedLatency === 'number' && Number.isFinite(payload.recommendedLatency) ? payload.recommendedLatency : null
  const warnings = isRecord(payload.warnings)
    ? { matchesLookahead: payload.warnings.matchesLookahead === true, disagreementTooHigh: payload.warnings.disagreementTooHigh === true }
    : null
  return {
    ok: payload.ok === true && recommended !== null,
    recommendedLatency: recommended,
    inputVersion: typeof payload.inputVersion === 'string' ? payload.inputVersion : null,
    strongInputMatch: typeof payload.strongInputMatch === 'boolean' ? payload.strongInputMatch : null,
    warnings,
    delays: Array.isArray(payload.delays) ? payload.delays.filter((delay): delay is number => typeof delay === 'number') : [],
    errorMessage: typeof payload.errorMessage === 'string' ? payload.errorMessage : (recommended === null ? 'NAM did not detect a usable latency from the output audio.' : null),
    output
  }
}
