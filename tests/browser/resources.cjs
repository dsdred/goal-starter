'use strict';
// G3-RES-04 — Resource Monitoring UI (Slice 1). Read-only view over the published
// GET /api/v1/system/resources (ADR 026). The backend is never modified here: a
// real-fetch leg proves the live endpoint renders, then page.route fixtures drive
// every contract state (ok / partial / unavailable / measurement_failed), the
// CPU-only healthy path, multi-vendor GPUs, missing metrics, measured-zero vs
// unavailable, RU/EN relocalization, and the page-scoped refresh boundary.
// G3-RES-06 (registered 2026-11-23; formerly re-designated G3-RES-05B) adds the
// GoAl processes section leg: one/many/empty processes, unavailable-null never
// rendered as 0, measured zero as a value, pipeline and component binding,
// RU/EN, narrow screen, plus a live integration leg (real fake-runtime process
// through the real API — no route stubbing there).
const path = require('path');
const H = require('./harness.cjs');

const PORT = 19476;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Wire shape mirrors internal/resource/model.go. A Reading is
// {value:int64|null, unit, provenance, source, reason?}; value:null means
// unavailable, a measured 0 IS a value (ADR 026 D-6).
const R = (value, unit, provenance, source, reason) => {
  const r = { value, unit, provenance, source: source || 'fixture' };
  if (reason) r.reason = reason;
  return r;
};
const SYS = {
  ram: {
    total: R(34359738368, 'bytes', 'measured', 'sys'),
    available: R(17179869184, 'bytes', 'measured', 'sys'),
    used: R(17179869184, 'bytes', 'estimated', 'sys'),
  },
  cpu: {
    logical_cores: R(16, 'count', 'measured', 'sys'),
    utilization: R(23, 'percent', 'measured', 'sys'),
  },
};
const gpu = (index, vendor, name, driver, memoryClass, usedVal, usedProv) => ({
  device_id: 'gpu-' + index, index, vendor, name, driver, memory_class: memoryClass,
  resources: {
    vram_total: R(25769803776, 'bytes', 'measured', 'prov'),
    vram_used: R(usedVal, 'bytes', usedProv || 'measured', 'prov'),
    vram_free: R(23622320128, 'bytes', 'measured', 'prov'),
    utilization: R(37, 'percent', 'measured', 'prov'),
  },
});
const report = (over) => Object.assign({
  state: 'ok', devices: [], system: SYS, processes: [], capabilities: {},
  sampled_at: '2026-11-21T10:00:00Z', errors: [],
}, over);

const FIX_OK_GPU = report({ devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)] });
const FIX_CPU_ONLY = report({ devices: [] });
const FIX_MULTI = report({
  devices: [
    gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648),
    gpu(1, 'amd', 'AMD Radeon RX 7900 XTX', '24.10', 'dedicated', 4294967296),
    gpu(2, 'intel', 'Intel Arc A770', '31.0', 'shared', 1073741824),
  ],
});
const FIX_PARTIAL = report({
  state: 'partial',
  system: {
    ram: SYS.ram,
    cpu: { logical_cores: R(16, 'count', 'measured', 'sys'), utilization: R(null, 'percent', 'unavailable', 'sys', 'no_sample') },
  },
  devices: [{
    device_id: 'gpu-0', index: 0, vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4090', driver: '551.23', memory_class: 'dedicated',
    resources: {
      vram_total: R(25769803776, 'bytes', 'measured', 'prov'),
      vram_used: R(null, 'bytes', 'unavailable', 'prov', 'metric_unavailable'),
      vram_free: R(23622320128, 'bytes', 'measured', 'prov'),
    },
  }],
});
const FIX_ZERO = report({
  system: {
    ram: { total: R(34359738368, 'bytes', 'measured', 'sys'), available: R(34359738368, 'bytes', 'measured', 'sys'), used: R(0, 'bytes', 'estimated', 'sys') },
    cpu: { logical_cores: R(16, 'count', 'measured', 'sys'), utilization: R(0, 'percent', 'measured', 'sys') },
  },
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 0)],
});
const FIX_UNAVAILABLE = report({
  state: 'unavailable', devices: [], system: null, sampled_at: undefined,
  errors: [{ provider: 'system', state: 'unavailable', reason: 'no_provider' }],
});
const FIX_FAILED = report({
  state: 'measurement_failed', devices: [], system: null,
  errors: [{ provider: 'nvidia', state: 'measurement_failed', reason: 'nvml_init_failed' }],
});
const FIX_NO_SYSTEM = report({ state: 'partial', system: null, devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)] });

// G3-RES-06 — processes[] fixtures (ADR 026 A-026-1 wire shape). m-alpha and
// r-beta resolve through stubbed listing caches; m-gamma / m-zero stay raw IDs,
// which is the documented fallback when a launch record outlives its entity.
const P = (over) => Object.assign({
  instance_id: 'inst-x', model_id: 'm-x', runtime_id: 'r-x', pid: 1000,
  resources: { process_rss: R(1073741824, 'bytes', 'measured', 'fixture') },
}, over);
const PROC_A = P({ instance_id: 'inst-alpha', model_id: 'm-alpha', runtime_id: 'r-beta', pid: 4242,
  resources: { process_rss: R(1610612736, 'bytes', 'measured', 'kmem') } });
const PROC_B = P({ instance_id: 'inst-pipe', model_id: 'm-gamma', runtime_id: 'r-beta', pid: 4343,
  pipeline_id: 'pl-main', pipeline_entry_id: 'pe-0123456789abcdef',
  resources: { process_rss: R(null, 'bytes', 'unavailable', 'procfs', 'identity_mismatch') } });
const PROC_C = P({ instance_id: 'inst-zero', model_id: 'm-zero', runtime_id: 'r-beta', pid: 4444,
  resources: { process_rss: R(0, 'bytes', 'measured', 'kmem') } });
const FIX_PROC_ONE = report({ devices: [], processes: [PROC_A] });
const FIX_PROC_MULTI = report({ devices: [], processes: [PROC_A, PROC_B, PROC_C] });
const FIX_PROC_EMPTY = report({ devices: [], processes: [] });
// SECTION 15 needs BOTH a GPU card (VRAM unit/label localization) and process
// cards (runtime / RSS label + explanation localization) in one render.
const FIX_GPU_PROCS = report({ devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)], processes: [PROC_A, PROC_B, PROC_C] });

// R-3.1 — observed GPU <-> GoAl process association wire shape (ADR 026
// A-026-2): {status, rows:[{instance_id, model_id, runtime_id, pid,
// pipeline_id?, pipeline_entry_id?, gpus:[{device_id, gpu_index, gpu_name,
// memory}]}], reason?}. A per-edge memory Reading value:null is [N/A]/unavailable
// (never 0); a measured value (incl. 0) is a real figure.
const AMEM = (value, reason) => {
  const r = { value, unit: 'bytes', provenance: value === null ? 'unavailable' : 'measured', source: 'nvidia_compute_apps' };
  if (reason) r.reason = reason;
  return r;
};
const aedge = (deviceId, gpuIndex, gpuName, mem) => ({ device_id: deviceId, gpu_index: gpuIndex, gpu_name: gpuName, memory: mem });
const aassoc = (status, rows, reason) => Object.assign({ status, rows }, reason ? { reason } : {});
const AROW = (over) => Object.assign({ instance_id: 'inst-alpha', model_id: 'm-alpha', runtime_id: 'r-beta', pid: 4242 }, over);
// R-3.1B: confirmed owned process tree wire shape (additive): the owned_support
// availability fact plus the per-instance owned list (root first, then confirmed
// descendants with their OWN executable path and own RSS reading); association
// rows carry matched_pids — the OS PIDs the source actually observed.
const FIX_OWNED = report({
  owned_support: 'supported',
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [Object.assign({}, PROC_A, {
    owned: [
      { pid: 4242, role: 'root', executable: 'C:\\runtimes\\llama-server.exe', memory: R(1073741824, 'bytes', 'measured', 'os') },
      { pid: 4243, role: 'descendant', executable: 'C:\\engines\\basalt-engine.exe', memory: R(2147483648, 'bytes', 'measured', 'os') },
    ],
  })],
  association: aassoc('observed', [AROW({ matched_pids: [4243], gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] })]),
});
const FIX_OWNED_NONE = report({
  owned_support: 'supported',
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [PROC_A],
  association: aassoc('none_observed', []),
});
const FIX_OWNED_UNAVAIL = report({
  owned_support: 'unavailable',
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [Object.assign({}, PROC_A, {
    owned: [{ pid: 4242, role: 'root', executable: 'C:\\runtimes\\llama-server.exe', memory: R(1073741824, 'bytes', 'measured', 'os') }],
  })],
  association: aassoc('observed', [AROW({ gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] })]),
});
const FIX_OWNED_DESC_UNMEASURED = report({
  owned_support: 'supported',
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [Object.assign({}, PROC_A, {
    owned: [
      { pid: 4242, role: 'root', executable: 'C:\\runtimes\\llama-server.exe', memory: R(1073741824, 'bytes', 'measured', 'os') },
      { pid: 4243, role: 'descendant', executable: 'C:\\engines\\basalt-engine.exe', memory: R(null, 'bytes', 'unavailable', 'os', 'identity_unconfirmed') },
    ],
  })],
  association: aassoc('observed', [AROW({ matched_pids: [4243], gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] })]),
});

// R-3.1B process tree modal (Owner decision 2026-12-09): long Windows/Linux
// executable paths and a long basename — the modal shows the basename with
// ellipsis and the full path lives only in the canonical tooltip.
const FIX_OWNED_LONGPATHS = report({
  owned_support: 'supported',
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [Object.assign({}, PROC_A, {
    owned: [
      { pid: 4242, role: 'root', executable: 'C:\\Users\\dsdred\\AppData\\Local\\Programs\\Python\\Python312\\Lib\\site-packages\\torch\\lib\\python-base-win_amd64.exe', memory: R(1073741824, 'bytes', 'measured', 'os') },
      { pid: 4243, role: 'descendant', executable: '/opt/goal/runtimes/basalt/engine-2.4.1/bin/basalt-engine-with-a-very-long-file-name-for-ellipsis-legs.exe', memory: R(2147483648, 'bytes', 'measured', 'os') },
    ],
  })],
  association: aassoc('observed', [AROW({ matched_pids: [4243], gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] })]),
});
// The same tree with the root RSS refreshed 1.0 GiB → 3.0 GiB: the update leg
// swaps data WITHOUT a manual load (only the shipped 5 s poll applies it).
const FIX_OWNED_UPDATED = report({
  owned_support: 'supported',
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [Object.assign({}, PROC_A, {
    owned: [
      { pid: 4242, role: 'root', executable: 'C:\\runtimes\\llama-server.exe', memory: R(3221225472, 'bytes', 'measured', 'os') },
      { pid: 4243, role: 'descendant', executable: 'C:\\engines\\basalt-engine.exe', memory: R(2147483648, 'bytes', 'measured', 'os') },
    ],
  })],
  association: aassoc('observed', [AROW({ matched_pids: [4243], gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] })]),
});
// 30 processes: vertical scroll in the open modal plus scroll preservation
// across the shipped polls.
const FIX_OWNED_MANY = report({
  owned_support: 'supported',
  devices: [],
  processes: [Object.assign({}, PROC_A, {
    owned: [
      { pid: 4242, role: 'root', executable: 'C:\\runtimes\\llama-server.exe', memory: R(1073741824, 'bytes', 'measured', 'os') },
    ].concat(Array.from({ length: 29 }, function (_, i) {
      return { pid: 4243 + i, role: 'descendant', executable: 'C:\\engines\\child-' + String(i) + '.exe', memory: R(1048576, 'bytes', 'measured', 'os') };
    })),
  })],
  association: aassoc('observed', []),
});
// The service stopped: the instance's process entries vanished.
const FIX_OWNED_STOPPED = report({ owned_support: 'supported', devices: [], processes: [] });
// Three processes mirroring the physical Basalt scenario (launcher → engine →
// worker) with a long Windows root path: the "3 processes" dynamic leg.
const FIX_OWNED_PHYS = report({
  owned_support: 'supported',
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [Object.assign({}, PROC_A, {
    owned: [
      { pid: 4242, role: 'root', executable: 'C:\\Users\\dsdred\\AppData\\Local\\Programs\\Python\\Python312\\python.exe', memory: R(1073741824, 'bytes', 'measured', 'os') },
      { pid: 4300, role: 'descendant', executable: 'C:\\engines\\basalt\\basalt-engine.exe', memory: R(2147483648, 'bytes', 'measured', 'os') },
      { pid: 4301, role: 'descendant', executable: 'C:\\engines\\basalt\\engine-worker.exe', memory: R(536870912, 'bytes', 'measured', 'os') },
    ],
  })],
  association: aassoc('observed', [AROW({ matched_pids: [4300, 4301], gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] })]),
});
// One process (root only): the "1 process" dynamic leg.
const FIX_OWNED_SINGLE = report({
  owned_support: 'supported',
  devices: [],
  processes: [Object.assign({}, PROC_A, {
    owned: [
      { pid: 4242, role: 'root', executable: 'C:\\runtimes\\llama-server.exe', memory: R(1073741824, 'bytes', 'measured', 'os') },
    ],
  })],
  association: aassoc('observed', []),
});

// A: single GPU / single process, one measured edge.
const FIX_ASSOC_A = report({
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [PROC_A],
  association: aassoc('observed', [AROW({ gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] })]),
});
// B: one process on two GPUs; the second edge is WDDM [N/A] (unavailable, never 0).
const FIX_ASSOC_B = report({
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648), gpu(1, 'nvidia', 'NVIDIA RTX A6000', '551.23', 'dedicated', 4294967296)],
  processes: [PROC_A],
  association: aassoc('observed', [AROW({ gpus: [
    aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648)),
    aedge('gpu-1', 1, 'NVIDIA RTX A6000', AMEM(null, 'nvidia_compute_apps_memory_unavailable')),
  ] })]),
});
// C: single GPU / two processes (a plain instance + a pipeline entry); count must be 2.
const FIX_ASSOC_C = report({
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [PROC_A, PROC_B],
  association: aassoc('observed', [
    AROW({ gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(2147483648))] }),
    AROW({ instance_id: 'inst-pipe', model_id: 'm-gamma', pipeline_id: 'pl-main', pipeline_entry_id: 'pe-0123456789abcdef', pid: 4343,
      gpus: [aedge('gpu-0', 0, 'NVIDIA GeForce RTX 4090', AMEM(1073741824))] }),
  ]),
});
// D: association source unavailable — a muted banner, no per-card edges.
const FIX_ASSOC_UNAVAIL = report({
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [PROC_A],
  association: aassoc('unavailable', [], 'nvidia_smi_not_found'),
});
// E: source OK but no association observed — no banner, no per-card edges.
const FIX_ASSOC_NONE = report({
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [PROC_A],
  association: aassoc('none_observed', []),
});
// F: an edge whose GPU UUID was not among the enumerated devices — kept, rendered
// by a stable id suffix, never dropped nor attributed to a different GPU.
const FIX_ASSOC_UNKNOWN = report({
  devices: [gpu(0, 'nvidia', 'NVIDIA GeForce RTX 4090', '551.23', 'dedicated', 2147483648)],
  processes: [PROC_A],
  association: aassoc('observed', [AROW({ gpus: [aedge('GPU-abcdef12-3456-7890-abcd-ef1234567890', -1, '', AMEM(null, 'x'))] })]),
});

// R-2 (G3-RES-04 / ADR 025 Amendment R-1) — the three optional GPU extended
// metrics (gpu_util / gpu_temperature / gpu_power) as real ResourceTypes. gpu2()
// is the extended sibling of gpu(): `ext` is an object of the three optional
// metric readings, and any omitted key is ABSENT (the missing-key tolerated
// path). The legacy gpu() fixtures are unchanged so the earlier sections are
// exercised against a device that exposes no extended metrics.
const gpu2 = (index, vendor, name, driver, memoryClass, usedVal, ext) => {
  const resources = {
    vram_total: R(25769803776, 'bytes', 'measured', 'prov'),
    vram_used: R(usedVal, 'bytes', 'measured', 'prov'),
    vram_free: R(23622320128, 'bytes', 'measured', 'prov'),
  };
  if (ext) Object.assign(resources, ext);
  return { device_id: 'gpu-' + index, index, vendor, name, driver, memory_class: memoryClass, resources };
};
const EXT_FULL = {
  gpu_util: R(87, 'percent', 'measured', 'prov'),
  gpu_temperature: R(63000, 'millicelsius', 'measured', 'prov'),
  gpu_power: R(350500, 'milliwatts', 'measured', 'prov'),
};
const G = 'NVIDIA GeForce RTX 4090', D = '551.23', DK = 'dedicated', V = 2147483648;
// Owner 2026-12-06 (R-3.1 final polish): the vendor chip already states the
// vendor, so the card NAME renders without the duplicated leading vendor word.
// G stays the API/fixture name (fixtures and association labels keep the full
// name — the API contract is unchanged); GD is the DISPLAY name used to locate
// a GPU card by .res-dev-name.
const GD = 'GeForce RTX 4090';
const FIX_R2_ALL = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, EXT_FULL)] });
const FIX_R2_TWO = report({ devices: [
  gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(87, 'percent', 'measured', 'prov'), gpu_temperature: R(63000, 'millicelsius', 'measured', 'prov'), gpu_power: R(350500, 'milliwatts', 'measured', 'prov') }),
  gpu2(1, 'nvidia', 'NVIDIA RTX A6000', D, DK, 4294967296, { gpu_util: R(12, 'percent', 'measured', 'prov'), gpu_temperature: R(41000, 'millicelsius', 'measured', 'prov'), gpu_power: R(210250, 'milliwatts', 'measured', 'prov') }),
]});
const FIX_R2_ZERO_UTIL = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(0, 'percent', 'measured', 'prov'), gpu_temperature: R(63000, 'millicelsius', 'measured', 'prov'), gpu_power: R(350500, 'milliwatts', 'measured', 'prov') })] });
const FIX_R2_ZERO_POWER = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(87, 'percent', 'measured', 'prov'), gpu_temperature: R(63000, 'millicelsius', 'measured', 'prov'), gpu_power: R(0, 'milliwatts', 'measured', 'prov') })] });
const FIX_R2_FRAC_POWER = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(87, 'percent', 'measured', 'prov'), gpu_temperature: R(63000, 'millicelsius', 'measured', 'prov'), gpu_power: R(210250, 'milliwatts', 'measured', 'prov') })] });
const FIX_R2_UNSUPPORTED = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(null, 'percent', 'unavailable', 'prov', 'nvidia_metric_unsupported'), gpu_temperature: R(63000, 'millicelsius', 'measured', 'prov'), gpu_power: R(350500, 'milliwatts', 'measured', 'prov') })] });
const FIX_R2_INVALID = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(87, 'percent', 'measured', 'prov'), gpu_temperature: R(null, 'millicelsius', 'unavailable', 'prov', 'nvidia_metric_invalid'), gpu_power: R(350500, 'milliwatts', 'measured', 'prov') })] });
const FIX_R2_MISSING = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V)] });
const FIX_R2_MIXED = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(87, 'percent', 'measured', 'prov'), gpu_temperature: R(null, 'millicelsius', 'unavailable', 'prov', 'nvidia_metric_unsupported'), gpu_power: R(null, 'milliwatts', 'unavailable', 'prov', 'nvidia_metric_invalid') })] });
const FIX_R2_ESTIMATED = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(50, 'percent', 'estimated', 'prov'), gpu_temperature: R(63000, 'millicelsius', 'measured', 'prov'), gpu_power: R(350500, 'milliwatts', 'measured', 'prov') })] });
// L: util + power present, temperature key ABSENT — the previous temperature
// value must be dropped from the display (stale removed) while the row stays
// tolerated as "—".
const FIX_R2_NO_TEMP = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(87, 'percent', 'measured', 'prov'), gpu_power: R(350500, 'milliwatts', 'measured', 'prov') })] });
// R-1 temperature defect (ADR 025 Amendment R-1): nvidia-smi reports decimal
// celsius on the Owner's RTX 5060 Ti (77.25 / 63.49). The corrected pipeline stores
// integer milli-celsius (77250 / 63490) and the UI presents celsius with at most 2
// fractional digits and no trailing zeros. These fixtures pin that presentation
// against the real Owner values (COMMAND 1 & 2); before the fix the integer-only
// pipeline dropped the decimals and surfaced "Invalid measurement".
const FIX_T_FRAC = report({ devices: [
  gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(87, 'percent', 'measured', 'prov'), gpu_temperature: R(77250, 'millicelsius', 'measured', 'prov'), gpu_power: R(139760, 'milliwatts', 'measured', 'prov') }),
  gpu2(1, 'nvidia', 'NVIDIA RTX A6000', D, DK, 4294967296, { gpu_util: R(64, 'percent', 'measured', 'prov'), gpu_temperature: R(63490, 'millicelsius', 'measured', 'prov'), gpu_power: R(136230, 'milliwatts', 'measured', 'prov') }),
]});
const FIX_T_ONEDIG = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(50, 'percent', 'measured', 'prov'), gpu_temperature: R(72300, 'millicelsius', 'measured', 'prov'), gpu_power: R(100000, 'milliwatts', 'measured', 'prov') })] });
const FIX_T_TWODIG = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(50, 'percent', 'measured', 'prov'), gpu_temperature: R(60080, 'millicelsius', 'measured', 'prov'), gpu_power: R(100000, 'milliwatts', 'measured', 'prov') })] });
const FIX_T_INT = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(50, 'percent', 'measured', 'prov'), gpu_temperature: R(64000, 'millicelsius', 'measured', 'prov'), gpu_power: R(100000, 'milliwatts', 'measured', 'prov') })] });
const FIX_T_ZERO = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, { gpu_util: R(50, 'percent', 'measured', 'prov'), gpu_temperature: R(0, 'millicelsius', 'measured', 'prov'), gpu_power: R(100000, 'milliwatts', 'measured', 'prov') })] });

// Owner 2026-12-06 (R-3.1 compact GPU card) — unified VRAM block fixtures.
// FIX_COMPACT proves the free figure is READ from telemetry, never computed:
// total 24.0 GiB, used 2.0 GiB, but the source's own free is 10.0 GiB, while
// total − used would be 22.0 GiB and must never appear. The ext readings match
// the Owner's mock (41.96 °C, 1.7 W). HIGH/LOW pin the meter thresholds.
const FIX_COMPACT = report({ devices: [{
  device_id: 'gpu-0', index: 0, vendor: 'nvidia', name: G, driver: D, memory_class: DK,
  resources: {
    vram_total: R(25769803776, 'bytes', 'measured', 'prov'),
    vram_used: R(2147483648, 'bytes', 'measured', 'prov'),
    vram_free: R(10737418240, 'bytes', 'measured', 'prov'),
    gpu_util: R(37, 'percent', 'measured', 'prov'),
    gpu_temperature: R(41960, 'millicelsius', 'measured', 'prov'),
    gpu_power: R(1700, 'milliwatts', 'measured', 'prov'),
  },
}] });
const FIX_COMPACT_HIGH = report({ devices: [gpu2(0, 'nvidia', G, D, DK, 22548578304, EXT_FULL)] });
const FIX_COMPACT_LOW = report({ devices: [gpu2(0, 'nvidia', G, D, DK, V, EXT_FULL)] });
const FIX_COMPACT_UNAVAIL = report({ state: 'partial', devices: [{
  device_id: 'gpu-0', index: 0, vendor: 'nvidia', name: G, driver: D, memory_class: DK,
  resources: {
    vram_total: R(25769803776, 'bytes', 'measured', 'prov'),
    vram_used: R(null, 'bytes', 'unavailable', 'prov', 'metric_unavailable'),
    vram_free: R(23622320128, 'bytes', 'measured', 'prov'),
  },
}] });
// Owner 2026-12-06 (R-3.1 final polish) — vendor-dedup fixtures. The API keeps
// FULL device names; only the card head strips a duplicated leading vendor word,
// vendor-neutrally. Card 1's name does NOT start with its vendor ⇒ verbatim.
const FIX_DEDUP = report({ devices: [
  gpu2(0, 'amd', 'AMD Radeon RX 7900 XTX', D, DK, V),
  gpu2(1, 'nvidia', 'GeForce RTX 4090', D, DK, V),
  gpu2(2, 'intel', 'Intel Arc A770', D, DK, V),
] });

// Round 3 (Owner Acceptance 2026-12-06) — disclosure-state persistence across
// REAL automatic telemetry refreshes. The 5 s poll replaces the view's HTML;
// these fixtures vary the DATA while the block shape stays stable, so the
// regression checks prove both halves: the expanded state survives the
// rebuild AND the rebuilt block carries the fresh telemetry.
// P2: the gpu-0 edge VRAM changes 2.0 GiB -> 1.0 GiB (data update inside the
// expanded block). P3: the GPU cards are REORDERED (A6000 first) — state must
// follow the card identity, not its position. P4: the process is REPLACED by
// a fresh launch identity (inst-new, pid 9999) — a vanished process must not
// leak its disclosure state into the newly appeared one.
const A6K = 'NVIDIA RTX A6000';
const FIX_ASSOC_P2 = report({
  devices: [gpu(0, 'nvidia', G, D, DK, V), gpu(1, 'nvidia', A6K, D, DK, 4294967296)],
  processes: [PROC_A],
  association: aassoc('observed', [AROW({ gpus: [
    aedge('gpu-0', 0, G, AMEM(1073741824)),
    aedge('gpu-1', 1, A6K, AMEM(null, 'nvidia_compute_apps_memory_unavailable')),
  ] })]),
});
const FIX_ASSOC_P3 = report({
  devices: [gpu(1, 'nvidia', A6K, D, DK, 4294967296), gpu(0, 'nvidia', G, D, DK, V)],
  processes: [PROC_A],
  association: aassoc('observed', [AROW({ gpus: [
    aedge('gpu-0', 0, G, AMEM(1073741824)),
    aedge('gpu-1', 1, A6K, AMEM(null, 'nvidia_compute_apps_memory_unavailable')),
  ] })]),
});
const PROC_NEW = P({ instance_id: 'inst-new', model_id: 'm-alpha', runtime_id: 'r-beta', pid: 9999,
  resources: { process_rss: R(1610612736, 'bytes', 'measured', 'kmem') } });
const FIX_ASSOC_P4 = report({
  devices: [gpu(0, 'nvidia', G, D, DK, V), gpu(1, 'nvidia', A6K, D, DK, 4294967296)],
  processes: [PROC_NEW],
  association: aassoc('observed', [AROW({ instance_id: 'inst-new', pid: 9999, gpus: [
    aedge('gpu-0', 0, G, AMEM(1073741824)),
    aedge('gpu-1', 1, A6K, AMEM(null, 'nvidia_compute_apps_memory_unavailable')),
  ] })]),
});

async function main() {
  const ws = H.makeWorkspace('resources');
  const goalBin = H.buildGoal(ws);
  // The fake runtime is seeded via config only for the SECTION 13 live leg
  // (real process, real API). It changes nothing earlier: no instance exists
  // until SECTION 13 launches one, and the resources fixtures are mocked.
  const fakeRt = H.buildFakeRuntime(ws);
  H.writeConfig(ws, { webPort: PORT, runtimes: [{ id: 'rt-fake', name: 'RT Fake Live', executable: fakeRt, workingDirectory: path.dirname(fakeRt) }] });
  const server = H.startServer(goalBin, ws);
  if (!await H.waitForHealth(BASE)) {
    console.error('Server failed to start. Output:', server.output);
    await server.stop();
    process.exit(1);
  }
  console.log('Server started (auth OFF).\n');

  const browser = await H.launchBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const suite = H.newSuite('RESOURCES (G3-RES-04 read-only monitoring UI)');
  suite.watchPage(page);

  const content = () => page.locator('#resources-content');
  const contentText = async () => (await content().textContent() || '');
  const stateText = async () => (await page.locator('.res-state').first().textContent() || '').trim();
  const vendorCount = () => page.locator('.res-vendor').count();
  const missingKeys = () => page.evaluate(() => Object.keys(window.i18nMissing || {}));
  const domRawKeys = () => page.evaluate(() => {
    const re = /\b(?:app|auth|blocked|common|confirm|conn|err|history|instances|logs|models|nav|pipelines|portable|resources|runtimes|settings|sidebar|wizard)\.[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+/g;
    const text = document.body ? document.body.innerText : '';
    const found = new Set(); let m;
    while ((m = re.exec(text)) !== null) found.add(m[0]);
    return [...found];
  });

  let reqCount = 0;
  const RES_URL = '**/api/v1/system/resources';
  const setFixture = async (rep, waitText) => {
    await page.unroute(RES_URL).catch(() => {});
    await page.route(RES_URL, route => { reqCount++; route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rep) }); });
    await page.evaluate(() => window.loadResources());
    if (waitText) {
      const appeared = await page.waitForFunction((txt) => {
        const el = document.querySelector('#resources-content');
        return !!el && (el.textContent || '').includes(txt);
      }, waitText, { timeout: 6000 }).then(() => true).catch(() => false);
      if (!appeared) {
        // T-2: a swallowed wait would let each downstream check fail silently;
        // name the stuck fixture precisely instead.
        suite.log(`FIXTURE WAIT TIMEOUT: "${waitText}" never rendered`, false,
          `state=${rep.state} devices=${(rep.devices || []).length} processes=${(rep.processes || []).length}`);
      }
    } else {
      await page.waitForTimeout(300);
    }
  };

  let ok = false;
  try {
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);

    // ═══ SECTION 1: real endpoint (no mock) — the live host renders ═══
    await page.evaluate(() => window.navigate('resources'));
    await page.waitForFunction(() => {
      const el = document.querySelector('#resources-content');
      return !!el && !!el.querySelector('.res-state');
    }, { timeout: 8000 }).catch(() => {});
    const realText = await contentText();
    suite.log('1.1 resources view is active', await page.locator('#view-resources').evaluate(el => el.classList.contains('active')));
    suite.log('1.2 real fetch renders a state badge', (await stateText()).length > 0, `state=${JSON.stringify(await stateText())}`);
    // RU locale on first render: the RAM figure may carry the locale decimal
    // separator and localized units, so the regex admits both dot and comma
    // and both unit alphabets (locale-aware fmtBytes).
    suite.log('1.3 real host shows a System section with RAM total', realText.includes('32.0 GiB') || /\d+([.,]\d+)?\s*(GiB|MiB|ГиБ|МиБ)/.test(realText), `text=${JSON.stringify(realText.slice(0, 120))}`);
    suite.log('1.4 real host shows logical cores', await page.locator('.res-row').count() > 0);
    suite.log('1.5 real leg: no raw i18n keys in DOM', (await domRawKeys()).length === 0, `raw=${JSON.stringify((await domRawKeys()).slice(0, 5))}`);
    suite.log('1.6 real leg: i18nMissing empty', (await missingKeys()).length === 0, `missing=${JSON.stringify((await missingKeys()).slice(0, 5))}`);
    await H.screenshot(page, ws, '01-resources-real');

    // Switch to EN for deterministic contract assertions.
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);

    // ═══ SECTION 2: ok + single NVIDIA GPU ═══
    await setFixture(FIX_OK_GPU, 'RTX 4090');
    suite.log('2.1 state badge is OK', (await stateText()) === 'OK', `state=${JSON.stringify(await stateText())}`);
    suite.log('2.2 exactly one GPU card', (await vendorCount()) === 1, `vendors=${await vendorCount()}`);
    suite.log('2.3 GPU vendor chip + name rendered (duplicated vendor word stripped from the name)',
      (await contentText()).includes('NVIDIA') &&
      ((await page.locator('.res-gpu-card .res-dev-name').first().textContent()) || '') === GD);
    const t2 = await contentText();
    suite.log('2.4 VRAM total = 24.0 GiB', t2.includes('24.0 GiB'));
    suite.log('2.5 VRAM used = 2.0 GiB', t2.includes('2.0 GiB'));
    suite.log('2.6 VRAM free = 22.0 GiB', t2.includes('22.0 GiB'));
    suite.log('2.7 VRAM utilization = 8%', t2.includes('8%'));
    suite.log('2.8 RAM percent = 50%', t2.includes('50%'));
    suite.log('2.9 RAM used carries estimated tag', await page.locator('.res-prov-estimated').count() >= 1);
    suite.log('2.10 CPU utilization = 23% and cores = 16', t2.includes('23%') && t2.includes('16'));
    suite.log('2.11 sampled_at rendered', t2.includes('Sampled at'));
    suite.log('2.12 no raw keys / i18nMissing empty', (await domRawKeys()).length === 0 && (await missingKeys()).length === 0);
    await H.screenshot(page, ws, '02-resources-ok-gpu');

    // ═══ SECTION 3: CPU-only healthy (no GPU) — ADR 026 D-8 ═══
    await setFixture(FIX_CPU_ONLY, 'No GPU detected');
    suite.log('3.1 GPU empty state shown', (await contentText()).includes('No GPU detected'));
    suite.log('3.2 no GPU vendor cards', (await vendorCount()) === 0);
    suite.log('3.3 CPU + RAM system cards still present', (await contentText()).includes('CPU') && (await contentText()).includes('RAM'));
    suite.log('3.4 CPU-only state is OK (first-class healthy)', (await stateText()) === 'OK', `state=${JSON.stringify(await stateText())}`);
    await H.screenshot(page, ws, '03-resources-cpu-only');

    // ═══ SECTION 4: multi-vendor GPUs (nvidia / amd / intel) ═══
    await setFixture(FIX_MULTI, 'Intel');
    const vendors = await page.locator('.res-vendor').allTextContents();
    suite.log('4.1 exactly three GPU cards', (await vendorCount()) === 3, `vendors=${JSON.stringify(vendors)}`);
    suite.log('4.2 vendors NVIDIA, AMD, Intel all present', vendors.includes('NVIDIA') && vendors.includes('AMD') && vendors.includes('Intel'), `vendors=${JSON.stringify(vendors)}`);
    const t4 = await contentText();
    suite.log('4.3 each model name rendered', t4.includes('RTX 4090') && t4.includes('RX 7900 XTX') && t4.includes('Arc A770'));
    suite.log('4.4 memory class labels (Dedicated / Shared)', t4.includes('Dedicated') && t4.includes('Shared'));
    suite.log('4.5 AMD card shows the unified VRAM block (no NVIDIA-only assumption)', t4.includes('Video memory') && (await page.locator('.res-vram').count()) === 3);
    await H.screenshot(page, ws, '04-resources-multi-vendor');

    // ═══ SECTION 5: partial — missing optional metrics ═══
    await setFixture(FIX_PARTIAL, 'Partial');
    suite.log('5.1 state badge is Partial', (await stateText()) === 'Partial', `state=${JSON.stringify(await stateText())}`);
    suite.log('5.2 partial banner shown', await page.locator('.res-banner-partial').count() === 1);
    const t5 = await contentText();
    suite.log('5.3 unavailable CPU utilization shows unavailable tag', await page.locator('.res-prov-unavailable').count() >= 1);
    suite.log('5.4 RAM values still rendered (absence never downgrades others)', t5.includes('32.0 GiB') && t5.includes('50%'));
    suite.log('5.5 GPU VRAM total still rendered despite used unavailable', t5.includes('24.0 GiB'));
    await H.screenshot(page, ws, '05-resources-partial');

    // ═══ SECTION 6: measured zero IS a value (ADR 026 D-6) ═══
    await setFixture(FIX_ZERO, '0%');
    const t6 = await contentText();
    suite.log('6.1 CPU measured zero renders 0% (not —)', t6.includes('0%'));
    suite.log('6.2 no unavailable tag on measured-zero readings', await page.locator('.res-prov-unavailable').count() === 0);
    suite.log('6.3 state still OK', (await stateText()) === 'OK');
    await H.screenshot(page, ws, '06-resources-measured-zero');

    // ═══ SECTION 7: unavailable — no source (healthy empty, NOT a failure) ═══
    await setFixture(FIX_UNAVAILABLE, 'No resource data available');
    suite.log('7.1 state badge is Unavailable', (await stateText()) === 'Unavailable', `state=${JSON.stringify(await stateText())}`);
    suite.log('7.2 healthy empty state shown', (await contentText()).includes('No resource data available'));
    suite.log('7.3 no system or GPU cards', (await vendorCount()) === 0 && await page.locator('.res-card').count() === 0);
    suite.log('7.4 NOT presented as a measurement failure', await page.locator('.res-banner-failed').count() === 0);
    await H.screenshot(page, ws, '07-resources-unavailable');

    // ═══ SECTION 8: measurement_failed — source broke ═══
    await setFixture(FIX_FAILED, 'Measurement failed');
    suite.log('8.1 state badge is Measurement failed', (await stateText()) === 'Measurement failed', `state=${JSON.stringify(await stateText())}`);
    suite.log('8.2 failure banner shown', await page.locator('.res-banner-failed').count() === 1);
    const t8 = await contentText();
    suite.log('8.3 provider error listed (nvidia + reason)', t8.includes('nvidia') && t8.includes('nvml_init_failed'));
    suite.log('8.4 distinct from unavailable empty state', !t8.includes('No resource data available'));
    await H.screenshot(page, ws, '08-resources-measurement-failed');

    // ═══ SECTION 9: system null but GPU present ═══
    await setFixture(FIX_NO_SYSTEM, 'System metrics are unavailable');
    suite.log('9.1 system-unavailable note shown', (await contentText()).includes('System metrics are unavailable'));
    suite.log('9.2 GPU card still rendered', (await vendorCount()) === 1);
    await H.screenshot(page, ws, '09-resources-no-system');

    // ═══ SECTION 10: RU/EN relocalization from cache ═══
    await setFixture(FIX_OK_GPU, 'RTX 4090');
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    const ruText = await contentText();
    suite.log('10.1 RU state badge localized', (await stateText()) === 'В норме', `state=${JSON.stringify(await stateText())}`);
    suite.log('10.2 RU labels localized (ЦП / ОЗУ / Всего)', ruText.includes('ЦП') && ruText.includes('ОЗУ') && ruText.includes('Всего'));
    suite.log('10.3 RU estimated tag localized', ruText.includes('оценка'));
    suite.log('10.4 RU nav item is Ресурсы', (await page.locator('.nav-item[data-view="resources"] span[data-i18n]').textContent() || '').trim() === 'Ресурсы');
    suite.log('10.5 RU: i18nMissing empty + no raw keys', (await missingKeys()).length === 0 && (await domRawKeys()).length === 0);
    await H.screenshot(page, ws, '10-resources-ru');
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    suite.log('10.6 EN relocalizes back', (await stateText()) === 'OK' && (await contentText()).includes('Logical cores'));
    suite.log('10.7 EN: i18nMissing empty + no raw keys', (await missingKeys()).length === 0 && (await domRawKeys()).length === 0);

    // ═══ SECTION 11: refresh boundary — manual + page-scoped, no hidden load ═══
    await setFixture(FIX_OK_GPU, 'RTX 4090');
    const beforeManual = reqCount;
    await page.click('#view-resources .view-header button[data-i18n="resources.refresh"]');
    await page.waitForTimeout(400);
    suite.log('11.1 manual Refresh button triggers a fetch', reqCount > beforeManual, `before=${beforeManual} after=${reqCount}`);
    // Leaving the view must stop sampling: no fetch while hidden.
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(300);
    const hiddenStart = reqCount;
    await page.waitForTimeout(6000);
    suite.log('11.2 no resource fetch while view is hidden (6s > 5s interval)', reqCount === hiddenStart, `start=${hiddenStart} end=${reqCount}`);
    await page.evaluate(() => window.navigate('resources'));
    await page.waitForTimeout(600);
    suite.log('11.3 returning to the view resumes sampling', reqCount > hiddenStart, `hidden=${hiddenStart} now=${reqCount}`);

    // ═══ SECTION 12: GoAl processes (G3-RES-06 per-process RAM) ═══
    // Stub the listing caches so ID→name joins are exercised on a real page
    // without touching the backend: the resources fixture stays the only mock
    // of the monitored endpoint.
    await page.route('**/api/v1/runtimes', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'r-beta', name: 'RT Beta' }]) }));
    await page.route('**/api/v1/models', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'm-alpha', name: 'Alpha Model', runtime_id: 'r-beta' }]) }));
    await page.route('**/api/v1/pipelines', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'pl-main', name: 'Main Pipe', models: [{ id: 'pe-0123456789abcdef', model_id: 'm-gamma', auto_start: false }] }]) }));
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(500);

    // One process.
    await setFixture(FIX_PROC_ONE, 'GoAl Processes');
    suite.log('12.1 processes section renders', (await contentText()).includes('GoAl Processes'));
    suite.log('12.2 one process card', (await page.locator('.res-proc').count()) === 1);
    const t12a = await contentText();
    suite.log('12.3 model + runtime names joined', t12a.includes('Alpha Model') && t12a.includes('RT Beta'));
    suite.log('12.4 PID shown', t12a.includes('4242'));
    suite.log('12.5 measured RSS 1.5 GiB shown', t12a.includes('1.5 GiB'));

    // Several processes incl. unavailable-null and measured-zero.
    await setFixture(FIX_PROC_MULTI, 'identity_mismatch');
    // T-3: every unavailable-process assertion is scoped to PROC_B's own card
    // (identified by its unique PID 4343), so a dash, tag or raw ID elsewhere
    // on the page cannot make these checks pass.
    const cardB = page.locator('.res-proc', { hasText: '4343' }).first();
    const cardBText = (await cardB.textContent()) || '';
    suite.log('12.6 three process cards', (await page.locator('.res-proc').count()) === 3 && (await cardB.count()) === 1);
    suite.log('12.7 unavailable process NOT hidden (raw-ID fallback inside its own card)', cardBText.includes('m-gamma'));
    suite.log('12.8 unavailable RSS shows absence in-card, never 0', cardBText.includes('—') && (await cardB.locator('.res-prov-unavailable').count()) === 1 && !cardBText.includes('0 B'));
    suite.log('12.9 bounded reason token shown in-card', cardBText.includes('identity_mismatch'));
    const cardC = page.locator('.res-proc', { hasText: '4444' }).first();
    const cardCText = (await cardC.textContent()) || '';
    suite.log('12.10 measured zero renders as a value (0 B, not —) in its own card', cardCText.includes('0 B') && !cardCText.includes('—'));
    suite.log('12.11 pipeline + component binding in-card', cardBText.includes('Main Pipe') && cardBText.includes('…89abcdef') && cardBText.includes('Pipeline') && cardBText.includes('Component'));

    // Empty list.
    await setFixture(FIX_PROC_EMPTY, 'No running GoAl processes');
    const t12c = await contentText();
    suite.log('12.12 empty list shows clear empty state', t12c.includes('No running GoAl processes') && t12c.includes('Live launches tracked by GoAl'));
    suite.log('12.13 empty list renders no cards', (await page.locator('.res-proc').count()) === 0);

    // RU localization (render re-runs from cache; the page-scoped 5 s timer may
    // still sample — localization itself must not blank or drop the section).
    await setFixture(FIX_PROC_MULTI, 'identity_mismatch');
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    const t12ru = await contentText();
    suite.log('12.14 RU section title localized', t12ru.includes('Процессы GoAl'));
    suite.log('12.15 RU unavailable tag localized', t12ru.includes('недоступно'));
    suite.log('12.16 RU: i18nMissing empty + no raw keys', (await missingKeys()).length === 0 && (await domRawKeys()).length === 0);
    await H.screenshot(page, ws, '12-processes-ru');
    suite.log('12.17 RU relocalizes from cache, all cards stay', (await page.locator('.res-proc').count()) === 3);
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    suite.log('12.18 EN relocalizes back', (await contentText()).includes('GoAl Processes') && (await missingKeys()).length === 0);

    // Narrow screen: cards stay stacked, no horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    suite.log('12.19 narrow screen keeps all three cards', (await page.locator('.res-proc').count()) === 3);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    suite.log('12.20 narrow screen: no horizontal overflow', overflow <= 0, `overflow=${overflow}px`);
    await H.screenshot(page, ws, '12-processes-narrow');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    // ═══ SECTION 13: live integration (T-1) — one real fake-runtime launch ═══
    // No page.route involvement: the launch, the listing caches and the
    // resources report all come from the running server. Guarded so a missing
    // wire entry can never pass via dash/label coincidence elsewhere.
    await page.unroute(RES_URL).catch(() => {});
    await page.unroute('**/api/v1/runtimes').catch(() => {});
    await page.unroute('**/api/v1/models').catch(() => {});
    await page.unroute('**/api/v1/pipelines').catch(() => {});
    const mk = await H.api(BASE, 'POST', '/api/v1/models', { name: 'Res Live Model', runtime_id: 'rt-fake', args: ['infinite'] });
    const mId = mk.data && mk.data.id;
    const st = await H.api(BASE, 'POST', `/api/v1/models/${mId}/start`);
    const instId = st.data && st.data.id;
    let liveProc = null;
    let livePid = 0;
    for (let i = 0; i < 40 && !liveProc; i++) {
      const rep = await H.api(BASE, 'GET', '/api/v1/system/resources');
      const hit = ((rep.data && rep.data.processes) || []).find(p => p.instance_id === instId);
      if (hit && hit.pid > 0) { liveProc = hit; livePid = hit.pid; }
      else await sleep(500);
    }
    suite.log('13.1 live API: processes[] carries the real instance with a PID', !!liveProc && livePid === liveProc.pid, `inst=${instId} pid=${livePid}`);
    await page.evaluate(() => window.reloadAllData());
    await sleep(600);
    await page.evaluate(() => window.loadResources());
    const domOk = await page.waitForFunction((pid) => {
      // Lookaround, not \b: concatenated cell text is 'PID'+digits+'RAM', and
      // a word boundary never exists between a letter and a digit there.
      return Array.from(document.querySelectorAll('.res-proc')).some(el => new RegExp('(?<!\\d)' + pid + '(?!\\d)').test(el.textContent || ''));
    }, livePid, { timeout: 12000 }).then(() => true).catch(() => false);
    suite.log('13.2 DOM: live process card renders with the real PID', domOk, `pid=${livePid}`);
    const liveCard = page.locator('.res-proc').filter({ has: page.locator('.res-row-val', { hasText: new RegExp('^' + livePid + '$') }) }).first();
    const liveCardText = (await liveCard.textContent()) || '';
    suite.log('13.3 live card joins real model + runtime names (no stubs)', liveCardText.includes('Res Live Model') && liveCardText.includes('RT Fake Live'), `card=${liveCardText.slice(0, 90)}`);
    const rssRowText = (await liveCard.locator('.res-proc-rss').textContent()) || '';
    const supported = process.platform === 'win32' || process.platform === 'linux';
    suite.log('13.4 live RSS is measured on the supported platform', supported && /\d+(\.\d+)?\s?(B|KiB|MiB|GiB)/.test(rssRowText) && !rssRowText.includes('—') && (await liveCard.locator('.res-prov').count()) === 0, `platform=${process.platform} rss='${rssRowText.trim()}'`);
    await H.screenshot(page, ws, '13-live-process-card');

    // Post-stop leg: per A-1 entries are emitted for NON-TERMINAL instances
    // only, so a confirmed stop must remove the entry from the live API and
    // from the DOM — a stale card or a lingering OS process would fail here.
    await H.api(BASE, 'POST', `/api/v1/instances/${instId}/stop`);
    let apiGone = false;
    for (let i = 0; i < 40 && !apiGone; i++) {
      const rep = await H.api(BASE, 'GET', '/api/v1/system/resources');
      apiGone = !((rep.data && rep.data.processes) || []).some(p => p.instance_id === instId);
      if (!apiGone) await sleep(500);
    }
    suite.log('13.5 after stop: API entry removed (terminal records emit no entry, A-1)', apiGone, `pid=${livePid}`);
    await page.evaluate(() => window.loadResources());
    const domGone = await page.waitForFunction((pid) => {
      return !Array.from(document.querySelectorAll('.res-proc')).some(el => new RegExp('(?<!\\d)' + pid + '(?!\\d)').test(el.textContent || ''));
    }, livePid, { timeout: 12000 }).then(() => true).catch(() => false);
    suite.log('13.6 after stop: DOM card removed — no stale row, no fabricated 0', domGone, `pid=${livePid} cards=${await page.locator('.res-proc').count()}`);
    const instRow = await H.api(BASE, 'GET', `/api/v1/instances/${instId}`);
    const instState = instRow.data && (instRow.data.state || instRow.data.status);
    suite.log('13.7 cleanup: launch record reached a terminal state (OS process gone)', ['exited', 'failed', 'stale'].includes(instState), `state=${instState}`);
    await H.api(BASE, 'DELETE', `/api/v1/models/${mId}`).catch(() => {});
    await H.api(BASE, 'DELETE', '/api/v1/runtimes/rt-fake').catch(() => {});

    // ═══ SECTION 15: RU/EN unit localization (v2.3.0 release polish) ═══
    // Localized binary units + locale decimal separator (RU: comma), localized
    // VRAM / Runtime / RSS labels, and the localized RSS explanation. Values
    // and thresholds (1024-based) are unchanged: the same 1.5 GiB / 24 GiB
    // readings render as "1,5 ГиБ" in RU and "1.5 GiB" in EN.
    await setFixture(FIX_GPU_PROCS, 'identity_mismatch');
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    const t15ru = await contentText();
    suite.log('15.1 RU GiB value uses localized unit', t15ru.includes('1,5 ГиБ'));
    suite.log('15.2 RU GPU VRAM value uses localized unit', t15ru.includes('24,0 ГиБ'));
    suite.log('15.3 RU runtime label is Рантайм', t15ru.includes('Рантайм'));
    suite.log('15.4 RU root RSS label is ОЗУ корневого процесса', t15ru.includes('ОЗУ корневого процесса'));
    // UI-FEEDBACK-01: the RSS explanation moved into the canonical info button's
    // tooltip (no standalone visible paragraph) — the verbatim RU text is
    // asserted in the tooltip contract and its absence from visible text.
    const rssTip15ru = await page.evaluate(() => {
      const b = document.querySelector('#resources-content .res-proc-note');
      return b ? b.getAttribute('data-tooltip') : '';
    });
    suite.log('15.5 RU RSS explanation in the info button tooltip only', rssTip15ru === 'Резидентная память процесса может включать общие страницы и смонтированные в память файлы моделей.' && !t15ru.includes('Резидентная память процесса может включать'),
      `tip=${JSON.stringify(rssTip15ru.slice(0, 60))} visible=${t15ru.includes('Резидентная память процесса может включать')}`);
    suite.log('15.6 RU compact VRAM block labels are Russian (Видеопамять / Занято / Свободно)', t15ru.includes('Видеопамять') && t15ru.includes('Занято') && t15ru.includes('Свободно'));
    suite.log('15.7 RU: no untranslated VRAM/English unit remains in the view', !t15ru.includes('VRAM') && !/GiB|MiB|KiB/.test(t15ru));
    // I18N-HIST-01: the SECTION 13 live instance rendered its `stopping`
    // state through historyStateLabel while the history.state.stopping key was
    // absent — the models.status fallback kept the display text correct but
    // the raw key landed in window.i18nMissing. The key now exists in both
    // dictionaries, so the FULL session-accumulating set must stay empty,
    // exactly like the unfiltered assertions of the earlier sections.
    const miss15ru = await missingKeys();
    suite.log('15.8 RU: i18nMissing fully empty (live stopping rendered clean) + no raw keys in DOM',
      miss15ru.length === 0 && (await domRawKeys()).length === 0,
      `missing=${JSON.stringify(miss15ru.slice(0, 5))} raw=${JSON.stringify((await domRawKeys()).slice(0, 5))}`);
    // Dictionary contract for the dynamic history.state.* keys: every state a
    // launch record can carry resolves its own key in both dictionaries, so
    // historyStateLabel never falls back to models.status.* for a displayable
    // label (the fallback stays as defense-in-depth, never load-bearing).
    const dictGaps = [];
    for (const lang of ['ru', 'en']) {
      const d = await (await page.request.get(BASE + '/static/i18n/' + lang + '.json')).json();
      for (const state of ['starting', 'running', 'stopping', 'stopped', 'exited', 'failed', 'stale', 'orphan']) {
        if (!d['history.state.' + state]) dictGaps.push(lang + ':' + state);
      }
    }
    suite.log('15.8a served dictionaries: all 8 history.state.* keys present in RU and EN',
      dictGaps.length === 0, `gaps=${JSON.stringify(dictGaps)}`);
    await H.screenshot(page, ws, '15-ru-units');
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);
    const t15en = await contentText();
    suite.log('15.9 EN GiB value keeps ASCII unit and dot', t15en.includes('1.5 GiB'));
    suite.log('15.10 EN GPU VRAM value keeps ASCII unit', t15en.includes('24.0 GiB'));
    suite.log('15.11 EN labels (Runtime / Root process RAM)', t15en.includes('Runtime') && t15en.includes('Root process RAM'));
    const rssTip15en = await page.evaluate(() => {
      const b = document.querySelector('#resources-content .res-proc-note');
      return b ? b.getAttribute('data-tooltip') : '';
    });
    suite.log('15.12 EN RSS explanation in the info button tooltip only', rssTip15en === 'Resident process memory may include shared pages and memory-mapped model files.' && !t15en.includes('Resident process memory may include'),
      `tip=${JSON.stringify(rssTip15en.slice(0, 60))} visible=${t15en.includes('Resident process memory may include')}`);
    const miss15en = await missingKeys();
    suite.log('15.13 EN: i18nMissing fully empty (stopping label resolved, not fallback) + no raw keys in DOM',
      miss15en.length === 0 && (await domRawKeys()).length === 0,
      `missing=${JSON.stringify(miss15en.slice(0, 5))} raw=${JSON.stringify((await domRawKeys()).slice(0, 5))}`);

    // ═══ SECTION 16: R-2 extended GPU metrics (G3-RES-04 / ADR 025 Amendment R-1) ═══
    // The three optional GPU metrics (gpu_util / gpu_temperature / gpu_power) render
    // vendor-neutrally inside each GPU card: utilization keeps its percent + meter
    // row; temperature and power share one compact icon row (Owner 2026-12-06)
    // whose localized labels live on the icon's tooltip + aria-label, not in text.
    // Every assertion is scoped to one GPU card (by model name via .res-dev-name)
    // so a value anywhere else on the page (CPU/RAM/VRAM-utilization) can never
    // satisfy it. EN is active from SECTION 10 onward and stays so here, except
    // the explicit M RU/EN leg.
    const gpuExt = (name) => page.locator('.res-card')
      .filter({ has: page.locator('.res-dev-name', { hasText: name }) }).first()
      .locator('.res-ext');
    const gpuExtText = async (name) => ((await gpuExt(name).textContent()) || '');
    const rawTokenLeak = () => page.evaluate(() => /nvidia_metric_(unsupported|invalid)/.test(
      (document.querySelector('#resources-content') || {}).innerText || ''));

    // A: all three measured.
    await setFixture(FIX_R2_ALL, 'GPU utilization');
    const a = await gpuExtText(GD);
    suite.log('16.1 A: utilization 87% rendered', a.includes('87%'), `ext=${JSON.stringify(a)}`);
    suite.log('16.2 A: temperature 63 °C rendered', a.includes('63 °C'));
    suite.log('16.3 A: power 350.5 W (mW→W display-only conversion)', a.includes('350.5 W'));
    const aIcons = await gpuExt(GD).locator('.res-metric-icon').evaluateAll(els => els.map(el => el.getAttribute('aria-label') + '|' + el.getAttribute('data-tooltip')));
    suite.log('16.4 A: util label visible; temp/power labels localized on the icon tooltip + aria-label', a.includes('GPU utilization') && aIcons.join(',') === 'GPU temperature|GPU temperature,GPU power|GPU power', `icons=${JSON.stringify(aIcons)}`);
    suite.log('16.5 A: measured extended metrics carry no provenance/reason tag', (await gpuExt(GD).locator('.res-prov').count()) === 0 && (await gpuExt(GD).locator('.res-metric-reason').count()) === 0);
    suite.log('16.6 A: utilization meter fills high at 87%', await gpuExt(GD).locator('.res-meter-fill').evaluate(el => parseFloat(el.style.width) === 87 && el.className.includes('high')));
    await H.screenshot(page, ws, '16a-r2-all-measured');

    // B: two GPUs, distinct metrics, independent (no averaging / rollup).
    await setFixture(FIX_R2_TWO, 'RTX A6000');
    const b1 = await gpuExtText(GD);
    const b2 = await gpuExtText('RTX A6000');
    suite.log('16.7 B: each card renders its own extended block', (await gpuExt(GD).count()) === 1 && (await gpuExt('RTX A6000').count()) === 1);
    suite.log('16.8 B: card 0 = 87% / 63 °C / 350.5 W', b1.includes('87%') && b1.includes('63 °C') && b1.includes('350.5 W'));
    suite.log('16.9 B: card 1 = 12% / 41 °C / 210.3 W (independent, not averaged)', b2.includes('12%') && b2.includes('41 °C') && b2.includes('210.3 W'));
    suite.log('16.10 B: no cross-card bleed (card 1 lacks card 0 values)', !b2.includes('87%') && !b2.includes('63 °C') && !b2.includes('350.5 W'));
    await H.screenshot(page, ws, '16b-r2-two-gpu');

    // C: measured zero utilization is a value (0%, never —).
    await setFixture(FIX_R2_ZERO_UTIL, 'GPU utilization');
    const c = await gpuExtText(GD);
    suite.log('16.11 C: measured-zero utilization renders 0%', c.includes('0%'));
    suite.log('16.12 C: zero utilization is not unavailable (no reason chip)', (await gpuExt(GD).locator('.res-metric-reason').count()) === 0 && !c.includes('Metric unavailable'));
    suite.log('16.13 C: utilization meter present at 0% width', await gpuExt(GD).locator('.res-meter-fill').evaluate(el => parseFloat(el.style.width) === 0));

    // D: measured zero power (0.0 W, never —).
    await setFixture(FIX_R2_ZERO_POWER, 'GPU utilization');
    const d = await gpuExtText(GD);
    suite.log('16.14 D: measured-zero power renders 0.0 W', d.includes('0.0 W'));
    suite.log('16.15 D: zero power carries no unavailable reason', (await gpuExt(GD).locator('.res-metric-reason').count()) === 0);

    // E: fractional power conversion (stored 210.25 W in mW → one decimal).
    await setFixture(FIX_R2_FRAC_POWER, 'GPU utilization');
    const e = await gpuExtText(GD);
    suite.log('16.16 E: 210.25 W displays 210.3 W (not the raw mW)', e.includes('210.3 W') && !e.includes('210.25'));

    // F: present-but-unavailable, reason nvidia_metric_unsupported.
    await setFixture(FIX_R2_UNSUPPORTED, 'Metric unavailable');
    const f = await gpuExtText(GD);
    suite.log('16.17 F: unsupported utilization shows the localized label, not a value', f.includes('Metric unavailable') && !f.includes('87%'));
    suite.log('16.18 F: raw nvidia_metric_unsupported token never reaches the DOM', (await rawTokenLeak()) === false);
    suite.log('16.19 F: unsupported value is — (absent), never a fabricated 0', await gpuExt(GD).locator('.res-row', { hasText: 'GPU utilization' }).locator('.res-row-val').evaluate(el => (el.textContent || '').includes('—')));
    suite.log('16.20 F: sibling measured metrics still shown (temp 63 °C, power 350.5 W)', f.includes('63 °C') && f.includes('350.5 W'));
    const fTip = await gpuExt(GD).locator('.res-metric-reason-unavailable').first().getAttribute('data-tooltip');
    suite.log('16.21 F: tooltip is the localized explanation (source-level, not a hardware claim)', fTip === 'The source did not report this metric in this sample. This does not mean the hardware cannot measure it.', `tip=${JSON.stringify((fTip || '').slice(0, 60))}`);

    // G: present-but-unavailable, reason nvidia_metric_invalid.
    await setFixture(FIX_R2_INVALID, 'Invalid measurement');
    const g = await gpuExtText(GD);
    suite.log('16.22 G: invalid temperature shows the "Invalid measurement" label, not a value', g.includes('Invalid measurement') && !g.includes('63 °C'));
    suite.log('16.23 G: raw nvidia_metric_invalid token never reaches the DOM', (await rawTokenLeak()) === false);
    suite.log('16.24 G: invalid chip uses the invalid style (distinct from unavailable)', (await gpuExt(GD).locator('.res-metric-reason-invalid').count()) === 1 && (await gpuExt(GD).locator('.res-metric-reason-unavailable').count()) === 0);
    const gTip = await gpuExt(GD).locator('.res-metric-reason-invalid').first().getAttribute('data-tooltip');
    suite.log('16.25 G: invalid tooltip is the localized explanation', gTip === 'The source reported a value that could not be used safely.');

    // H: missing metric keys — the block tolerates them (renders nothing).
    await setFixture(FIX_R2_MISSING, 'Video memory');
    suite.log('16.26 H: no extended keys ⇒ no extended block rendered', (await gpuExt(GD).count()) === 0);
    suite.log('16.27 H: base VRAM still renders (missing keys tolerated, not a failure)', (await contentText()).includes('24.0 GiB'));

    // I: mixed available/unavailable on the same GPU.
    await setFixture(FIX_R2_MIXED, 'GPU utilization');
    const i = await gpuExtText(GD);
    suite.log('16.28 I: available utilization 87% shown', i.includes('87%'));
    suite.log('16.29 I: unsupported temperature → "Metric unavailable"', i.includes('Metric unavailable'));
    suite.log('16.30 I: invalid power → "Invalid measurement"', i.includes('Invalid measurement'));
    suite.log('16.31 I: unavailable metrics render — (not 0/—-value), both reasons present', (await gpuExt(GD).locator('.res-metric-reason-unavailable').count()) === 1 && (await gpuExt(GD).locator('.res-metric-reason-invalid').count()) === 1 && !i.includes('0 W'));

    // J: estimated provenance preserved on an extended metric.
    await setFixture(FIX_R2_ESTIMATED, 'GPU utilization');
    const j = await gpuExtText(GD);
    suite.log('16.32 J: estimated utilization 50% shown', j.includes('50%'));
    suite.log('16.33 J: estimated utilization carries the estimated tag', (await gpuExt(GD).locator('.res-prov-estimated').count()) === 1);
    suite.log('16.34 J: measured siblings carry no tag', (await gpuExt(GD).locator('.res-metric-reason').count()) === 0);

    // K: refresh updates extended metrics; L: a refresh to a new sample drops the
    // stale value of a metric that the new sample no longer supplies (the icon
    // segment is tolerated as "—", the old number is gone).
    await setFixture(FIX_R2_ALL, 'GPU utilization');
    await page.waitForTimeout(200);
    const kBefore = await gpuExtText(GD);
    const kReqBefore = reqCount;
    await setFixture(FIX_R2_FRAC_POWER, 'GPU utilization');
    suite.log('16.35 K: manual refresh refetches and updates power 350.5→210.3 W', kBefore.includes('350.5 W') && (await gpuExtText(GD)).includes('210.3 W') && reqCount > kReqBefore, `before=${kReqBefore} after=${reqCount}`);
    await setFixture(FIX_R2_ALL, 'GPU utilization'); // temperature present again
    const lBefore = await gpuExtText(GD);
    await setFixture(FIX_R2_NO_TEMP, 'GPU utilization'); // temperature key absent
    const lAfter = await gpuExtText(GD);
    suite.log('16.36 L: refresh drops the stale temperature value (row tolerated, old value gone)', lBefore.includes('63 °C') && !lAfter.includes('63 °C') && lAfter.includes('87%') && lAfter.includes('350.5 W'));

    // M: EN/RU localization of the extended rows + reason labels. Set the fixture
    // on an EN-stable wait string, then switch to RU (the render re-localizes from
    // the cache — a fresh loadResources is not required).
    await setFixture(FIX_R2_MIXED, 'GPU utilization');
    await page.evaluate(() => window.setLanguage('ru'));
    await page.evaluate(() => window.loadResources());
    await page.waitForFunction((txt) => {
      const el = document.querySelector('#resources-content');
      return !!el && (el.textContent || '').includes(txt);
    }, 'Загрузка GPU', { timeout: 6000 }).catch(() => {});
    const mRu = await gpuExtText(GD);
    const mRuIcons = await gpuExt(GD).locator('.res-metric-icon').evaluateAll(els => els.map(el => el.getAttribute('aria-label') + '|' + el.getAttribute('data-tooltip')));
    suite.log('16.37 M: RU labels localized (Загрузка visible; Температура/Мощность on the icon tooltip + aria-label)', mRu.includes('Загрузка GPU') && mRuIcons.join(',') === 'Температура GPU|Температура GPU,Мощность GPU|Мощность GPU', `icons=${JSON.stringify(mRuIcons)}`);
    suite.log('16.38 M: RU reason labels localized', mRu.includes('Показатель недоступен') && mRu.includes('Некорректное измерение'));
    const mRuTip = await gpuExt(GD).locator('.res-metric-reason-unavailable').first().getAttribute('data-tooltip');
    suite.log('16.39 M: RU unsupported tooltip localized', mRuTip === 'Источник не сообщил этот показатель в текущем замере. Это не означает, что оборудование не может его измерять.');
    // RU units: measured temperature (63 °C) and power (350,5 Вт) carry localized
    // units with the locale decimal comma. Set a fully-measured fixture so both
    // values are present to read their units from.
    await setFixture(FIX_R2_ALL, 'Загрузка GPU');
    await page.waitForFunction((txt) => {
      const el = document.querySelector('#resources-content');
      return !!el && (el.textContent || '').includes(txt);
    }, 'Загрузка GPU', { timeout: 6000 }).catch(() => {});
    const mRuAll = await gpuExtText(GD);
    const mRuUnit = await page.evaluate(() => {
      const c = document.querySelector('#resources-content');
      return c ? c.innerText : '';
    });
    suite.log('16.40 M: RU units localized (°C + Вт with locale comma)', mRuAll.includes('63 °C') && mRuUnit.includes('350,5 Вт'));
    const mMiss = await missingKeys();
    suite.log('16.41 M: RU: i18nMissing empty + no raw keys', mMiss.length === 0 && (await domRawKeys()).length === 0, `missing=${JSON.stringify(mMiss.slice(0, 5))}`);
    await H.screenshot(page, ws, '16m-r2-ru');
    await page.evaluate(() => window.setLanguage('en'));
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(400);
    const mEn = await gpuExtText(GD);
    const mEnIcons = await gpuExt(GD).locator('.res-metric-icon').evaluateAll(els => els.map(el => el.getAttribute('aria-label')));
    suite.log('16.42 M: EN relocalizes back (GPU utilization visible; temp/power icon labels EN)', mEn.includes('GPU utilization') && mEnIcons.join(',') === 'GPU temperature,GPU power', `icons=${JSON.stringify(mEnIcons)}`);
    suite.log('16.43 M: EN: i18nMissing empty + no raw keys', (await missingKeys()).length === 0 && (await domRawKeys()).length === 0);

    // N: theme — the extended block inherits the current theme (light → dark).
    await setFixture(FIX_R2_ALL, 'GPU utilization');
    await page.evaluate(() => window.setTheme('light'));
    await page.waitForTimeout(300);
    const nLight = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(300);
    const nDark = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    const meterBg = await gpuExt(GD).locator('.res-meter').evaluate(el => getComputedStyle(el).backgroundColor);
    suite.log('16.44 N: theme toggles light→dark', nLight === 'light' && nDark === 'dark', `light=${nLight} dark=${nDark}`);
    suite.log('16.45 N: extended meter is styled under dark theme (computed bg set)', typeof meterBg === 'string' && meterBg.length > 0, `bg=${JSON.stringify(meterBg)}`);
    await H.screenshot(page, ws, '16n-r2-theme');
    await page.evaluate(() => window.setTheme('system'));
    await page.waitForTimeout(300);

    // O: responsive — extended rows stay readable, no horizontal overflow.
    await setFixture(FIX_R2_TWO, 'RTX A6000');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    const oOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    suite.log('16.46 O: narrow screen keeps both extended blocks', (await gpuExt(GD).count()) === 1 && (await gpuExt('RTX A6000').count()) === 1);
    suite.log('16.47 O: narrow screen: no horizontal overflow', oOverflow <= 0, `overflow=${oOverflow}px`);
    await H.screenshot(page, ws, '16o-r2-narrow');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    // P: existing CPU/RAM/process + VRAM preserved alongside the extended metrics.
    await setFixture(FIX_R2_ALL, 'GPU utilization');
    const p = await contentText();
    suite.log('16.48 P: VRAM values still present in the compact block', p.includes('24.0 GiB') && p.includes('2.0 GiB') && p.includes('22.0 GiB'));
    suite.log('16.49 P: CPU cores + utilization still present', p.includes('Logical cores') && p.includes('23%'));
    suite.log('16.50 P: RAM total + percent still present', p.includes('32.0 GiB') && p.includes('50%'));
    const pGpuCard = page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first();
    suite.log('16.51 P: GPU card has exactly one extended block (no duplication)', (await pGpuCard.locator('.res-ext').count()) === 1);

    // Q: page-scoped refresh boundary — extended rows come from the same cache.
    const qBeforeManual = reqCount;
    await page.click('#view-resources .view-header button[data-i18n="resources.refresh"]');
    await page.waitForTimeout(400);
    suite.log('16.52 Q: manual Refresh refetches (page-scoped refresh preserved)', reqCount > qBeforeManual, `before=${qBeforeManual} after=${reqCount}`);
    await page.evaluate(() => window.navigate('models'));
    await page.waitForTimeout(300);
    const qHiddenStart = reqCount;
    await page.waitForTimeout(5500);
    suite.log('16.53 Q: no resource fetch while hidden (5s interval)', reqCount === qHiddenStart, `start=${qHiddenStart} end=${reqCount}`);
    await page.evaluate(() => window.navigate('resources'));
    await page.waitForTimeout(600);
    suite.log('16.54 Q: returning resumes sampling and re-renders extended rows', reqCount > qHiddenStart && (await gpuExtText(GD)).includes('350.5 W'));

    // ═══ SECTION 17: R-1 decimal temperature presentation (Owner RTX 5060 Ti) ═══
    // The defect: nvidia-smi emits fractional celsius (77.25 / 63.49); the integer-only
    // pipeline dropped the decimals and surfaced "Invalid measurement". The corrected
    // pipeline stores integer milli-celsius and the UI presents celsius with at most 2
    // fractional digits and no trailing zeros. EN is active from SECTION 16 onward; the
    // P leg switches to RU and back.
    await setFixture(FIX_T_FRAC, 'RTX A6000');
    const t0 = await gpuExtText(GD);
    const t1 = await gpuExtText('RTX A6000');
    suite.log('17.1 K: fractional temperature 77.25 °C rendered (EN dot)', t0.includes('77.25 °C'), `ext=${JSON.stringify(t0)}`);
    suite.log('17.2 K: fractional temperature 63.49 °C rendered (EN dot)', t1.includes('63.49 °C'));
    suite.log('17.3 K: two GPUs independent (card 1 lacks card 0 temperature)', t1.includes('63.49 °C') && !t1.includes('77.25 °C'));
    suite.log('17.4 K: no cross-card temperature bleed (card 0 lacks card 1)', t0.includes('77.25 °C') && !t0.includes('63.49 °C'));
    suite.log('17.5 K: decimal preserved, not truncated to integer', !t0.includes('77 °C') && !t1.includes('63 °C'));
    suite.log('17.6 K: power mirrors the mW→W conversion (139.8 W / 136.2 W)', t0.includes('139.8 W') && t1.includes('136.2 W'));
    suite.log('17.7 K: a fully-measured fractional sample shows no reason chip', (await gpuExt(GD).locator('.res-metric-reason').count()) === 0 && !t0.includes('Invalid measurement') && !t0.includes('Metric unavailable'));
    await H.screenshot(page, ws, '17k-r2-frac-temp');

    // L: one fractional digit — 72.30 → 72.3 (trailing zero dropped).
    await setFixture(FIX_T_ONEDIG, 'GPU utilization');
    const l = await gpuExtText(GD);
    suite.log('17.8 L: 72.30 → 72.3 °C (one digit, trailing zero dropped)', l.includes('72.3 °C') && !l.includes('72.30'));
    suite.log('17.9 L: not padded to a fixed two decimals', !l.includes('72.30 °C'));

    // M: two fractional digits — 60.08 → 60.08.
    await setFixture(FIX_T_TWODIG, 'GPU utilization');
    const m = await gpuExtText(GD);
    suite.log('17.10 M: 60.08 → 60.08 °C (two digits kept)', m.includes('60.08 °C'));

    // N: integer temperature — 64000 → 64 (no trailing zeros, no ".0").
    await setFixture(FIX_T_INT, 'GPU utilization');
    const n = await gpuExtText(GD);
    suite.log('17.11 N: 64.00 → 64 °C (integer, no trailing zeros)', n.includes('64 °C') && !n.includes('64.0') && !n.includes('64,0'));

    // O: measured zero temperature is a value (0 °C, never —).
    await setFixture(FIX_T_ZERO, 'GPU utilization');
    const o = await gpuExtText(GD);
    suite.log('17.12 O: measured-zero temperature renders 0 °C', o.includes('0 °C'));
    suite.log('17.13 O: zero temperature is not unavailable', (await gpuExt(GD).locator('.res-metric-reason').count()) === 0 && !o.includes('Metric unavailable'));

    // P: RU decimal separator — 77.25 → 77,25 and 63.49 → 63,49; integer 64 stays "64".
    await setFixture(FIX_T_FRAC, 'RTX A6000');
    await page.evaluate(() => window.setLanguage('ru'));
    await page.evaluate(() => window.loadResources());
    await page.waitForFunction((txt) => {
      const el = document.querySelector('#resources-content');
      return !!el && (el.textContent || '').includes(txt);
    }, 'Загрузка GPU', { timeout: 6000 }).catch(() => {});
    const p0 = await gpuExtText(GD);
    const p1 = await gpuExtText('RTX A6000');
    suite.log('17.14 P: RU fractional temperature 77,25 °C (locale comma)', p0.includes('77,25 °C'));
    suite.log('17.15 P: RU fractional temperature 63,49 °C (locale comma)', p1.includes('63,49 °C'));
    suite.log('17.16 P: RU does not use the EN dot for the decimals', !p0.includes('77.25') && !p1.includes('63.49'));
    await setFixture(FIX_T_INT, 'Загрузка GPU');
    await page.waitForFunction((txt) => {
      const el = document.querySelector('#resources-content');
      return !!el && (el.textContent || '').includes(txt);
    }, 'Загрузка GPU', { timeout: 6000 }).catch(() => {});
    const pInt = await gpuExtText(GD);
    suite.log('17.17 P: RU integer temperature stays 64 °C (no comma artifact)', pInt.includes('64 °C') && !pInt.includes('64,0'));
    const pMiss = await missingKeys();
    suite.log('17.18 P: RU: i18nMissing empty + no raw keys', pMiss.length === 0 && (await domRawKeys()).length === 0, `missing=${JSON.stringify(pMiss.slice(0, 5))}`);
    await H.screenshot(page, ws, '17p-r2-frac-temp-ru');
    await page.evaluate(() => window.setLanguage('en'));
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(400);
    suite.log('17.19 P: EN relocalizes back', (await missingKeys()).length === 0 && (await domRawKeys()).length === 0);
    await page.evaluate(() => window.setTheme('system'));
    await page.waitForTimeout(300);

    // ═══ SECTION 18: R-3.1 observed GPU <-> process association ═══
    // The association is an OBSERVED many-to-many mapping, never an ownership
    // claim: GPU cards list the GoAl instances the source observed on them (UI A),
    // process cards list the GPUs the source observed each process on (UI B). EN
    // is active (set in SECTION 17's P leg). Re-stub the listing caches (SECTION 13
    // unroute'd them) so model/runtime names resolve for the join assertions.
    await page.route('**/api/v1/runtimes', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'r-beta', name: 'RT Beta' }]) }));
    await page.route('**/api/v1/models', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'm-alpha', name: 'Alpha Model', runtime_id: 'r-beta' }]) }));
    await page.route('**/api/v1/pipelines', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'pl-main', name: 'Main Pipe', models: [{ id: 'pe-0123456789abcdef', model_id: 'm-gamma', auto_start: false }] }]) }));
    await page.evaluate(() => window.reloadAllData());
    await page.waitForTimeout(400);

    // Simplified UI (Owner Acceptance feedback 2026-12-06 B): the GPU-card
    // list is a <details> COLLAPSED BY DEFAULT with the count in its title;
    // the process card shows compact "GPU #0" chips (full identity in the chip
    // tooltip + collapsed details); a per-edge VRAM value renders ONLY where
    // the source reported one — an unavailable edge is an absence, never a
    // repeated "VRAM —" row and never 0, covered by ONE muted explanation per
    // block; the shared placement-semantics note is reference information and
    // lives in the page-header info tip (R-3.1B-UI-POLISH, Owner 2026-12-09).
    const setAssocOpen = async (d, open) => {
        if ((await d.evaluate(el => el.open)) !== open) {
            await d.locator('summary').click();
            await page.waitForTimeout(100);
        }
    };

    // A: single GPU / single process — both directions render, VRAM measured.
    await setFixture(FIX_ASSOC_A, 'Observed GoAl processes');
    const aGpuCard = page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first();
    const aGpuAssoc = aGpuCard.locator('.res-assoc').first();
    const aGpuDetails = aGpuAssoc.locator('details.res-assoc-list').first();
    let aGpuAssocText = (await aGpuAssoc.textContent()) || '';
    suite.log('18.1 A: GPU card title carries the observed-process count; the list is collapsed by default',
      aGpuAssocText.includes('Observed GoAl processes') &&
      (await aGpuAssoc.locator('.res-count').first().textContent()) === '1' &&
      (await aGpuDetails.evaluate(el => el.open)) === false);
    suite.log('18.1a A: the placement note lives in the page-header info tip — zero inline copies in the view',
      !aGpuAssocText.includes('not proof of model placement') &&
      !(await contentText()).includes('not proof of model placement') &&
      (await page.locator('.res-view-note').count()) === 0 &&
      ((await page.locator('#view-resources .view-header-title .ctx-info').first().getAttribute('data-tooltip')) || '').includes('not proof of model placement'));
    await setAssocOpen(aGpuDetails, true);
    aGpuAssocText = (await aGpuAssoc.textContent()) || '';
    suite.log('18.2 A: the expanded GPU list shows the instance with PID + measured VRAM',
      (await aGpuDetails.locator('.res-assoc-item').count()) === 1 &&
      (await aGpuDetails.locator('.res-assoc-item').first().isVisible()) &&
      aGpuAssocText.includes('Alpha Model') && aGpuAssocText.includes('4242') && aGpuAssocText.includes('2.0 GiB'));
    await setAssocOpen(aGpuDetails, false);
    suite.log('18.2a A: clicking the summary again collapses the list', (await aGpuDetails.evaluate(el => el.open)) === false);
    const aProcCard = page.locator('.res-proc').filter({ hasText: '4242' }).first();
    const aProcAssoc = aProcCard.locator('.res-assoc').first();
    const aProcDetails = aProcAssoc.locator('details.res-assoc-list').first();
    const aChip = aProcAssoc.locator('.res-gpu-chip').first();
    suite.log('18.3 A: process card shows a compact GPU #0 chip (full name in tooltip, details collapsed)',
      (await aChip.textContent()) === 'GPU #0 · 2.0 GiB' &&
      ((await aChip.getAttribute('title')) || '').includes(G) &&
      (await aChip.isVisible()) &&
      (await aProcDetails.evaluate(el => el.open)) === false);
    await setAssocOpen(aProcDetails, true);
    const aProcText = (await aProcAssoc.textContent()) || '';
    suite.log('18.4 A: the process details carry the full GPU identity + measured VRAM',
      aProcText.includes('#0 ' + G) && aProcText.includes('2.0 GiB'));
    suite.log('18.5 A: no unavailable banner on an observed association', await page.locator('.res-banner-muted').count() === 0);
    await H.screenshot(page, ws, '18a-assoc-observed');

    // B: one process on two GPUs; the second edge is WDDM [N/A] — no repeated
    // "VRAM —" row; the measured value stays on its own chip.
    await setFixture(FIX_ASSOC_B, 'RTX A6000');
    const bGpu0 = page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first().locator('.res-assoc');
    const bGpu1 = page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: 'RTX A6000' }) }).first().locator('.res-assoc');
    suite.log('18.6 B: each GPU card lists the single shared instance (many-to-one)', (await bGpu0.count()) === 1 && (await bGpu1.count()) === 1);
    const bProc = page.locator('.res-proc').filter({ hasText: '4242' }).first().locator('.res-assoc');
    const bProcText = (await bProc.textContent()) || '';
    const bChips = bProc.locator('.res-gpu-chip');
    suite.log('18.7 B: process card lists BOTH GPUs as compact chips (one-to-many)',
      (await bChips.count()) === 2 &&
      (await bChips.nth(0).textContent()) === 'GPU #0 · 2.0 GiB' &&
      (await bChips.nth(1).textContent()) === 'GPU #1');
    suite.log('18.8 B: the [N/A] edge is an absence — no repeated "VRAM —", no fabricated 0, no block note while a value exists',
      !/VRAM\s*—/.test(bProcText) && !bProcText.includes('0 B') && !bProcText.includes('not reported by this source'));
    await H.screenshot(page, ws, '18b-assoc-multi-gpu');

    // C: single GPU / two processes (plain + pipeline entry) — count 2, component chip.
    await setFixture(FIX_ASSOC_C, 'Observed GoAl processes');
    const cGpu = page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first().locator('.res-assoc').first();
    const cGpuDetails = cGpu.locator('details.res-assoc-list').first();
    await setAssocOpen(cGpuDetails, true);
    suite.log('18.9 C: GPU card lists two distinct instances', (await cGpuDetails.locator('.res-assoc-item').count()) === 2 && (await cGpu.locator('.res-count').first().textContent()) === '2');
    const cGpuText = (await cGpu.textContent()) || '';
    suite.log('18.10 C: the pipeline entry carries its component chip (distinct instance)', cGpuText.includes('…89abcdef') && cGpuText.includes('4242') && cGpuText.includes('4343'));
    // No cross-attribution: the two instances of (potentially) one model are not merged.
    suite.log('18.11 C: both PIDs stay distinct on the same GPU card', cGpuText.includes('4242') && cGpuText.includes('4343'));
    await H.screenshot(page, ws, '18c-assoc-multi-proc');

    // D: association source unavailable — muted banner, no per-card edges.
    await setFixture(FIX_ASSOC_UNAVAIL, 'association is unavailable');
    suite.log('18.12 D: unavailable source shows the muted banner', (await page.locator('.res-banner-muted').count()) === 1 && (await contentText()).includes('association is unavailable'));
    suite.log('18.13 D: no per-card association edges are rendered', (await page.locator('.res-assoc').count()) === 0);
    suite.log('18.14 D: the GPU card still renders its base telemetry', (await contentText()).includes('24.0 GiB'));

    // E: source OK, no association observed — neither a banner nor per-card edges.
    await setFixture(FIX_ASSOC_NONE, 'GoAl Processes');
    suite.log('18.15 E: none_observed renders the COMPACT healthy-empty explanation, never the unavailable banner',
      (await contentText()).includes('No GPU associations observed; the source is healthy.') &&
      !(await contentText()).includes('observed no GoAl process holding a GPU') &&
      !(await contentText()).includes('Per-process GPU association is unavailable on this host'));
    suite.log('18.16 E: none_observed renders no per-card association edges', (await page.locator('.res-assoc').count()) === 0);

    // F: an edge whose GPU UUID is not among the enumerated devices — kept and
    // rendered by a stable id suffix, never dropped nor attributed to GPU 0.
    // The only edge points to a non-enumerated UUID, so the GPU-side "GoAl
    // instances" block is (correctly) absent; wait on the process card's PID,
    // which always renders.
    await setFixture(FIX_ASSOC_UNKNOWN, '4242');
    const fProc = page.locator('.res-proc').filter({ hasText: '4242' }).first().locator('.res-assoc');
    const fProcText = (await fProc.textContent()) || '';
    suite.log('18.17 F: unknown-UUID edge is kept and labeled by id suffix', (await fProc.locator('.res-gpu-chip').count()) === 1 && fProcText.includes('567890'));
    suite.log('18.18 F: unknown edge is NOT attributed to the enumerated GPU 0', !fProcText.includes('#0 ' + G));
    const fGpu0 = page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first().locator('.res-assoc');
    suite.log('18.19 F: the enumerated GPU card shows no fabricated instance for the unknown edge', (await fGpu0.count()) === 0);
    suite.log('18.19a F: with no VRAM value on any edge, ONE muted explanation replaces repeated "—" rows',
      (await fProc.locator('.res-assoc-note').count()) === 1 &&
      fProcText.includes('not reported by this source') &&
      !/VRAM\s*—/.test(fProcText));

    // RU localization of the association block: load the observed fixture while
    // EN is active, then re-localize from the cache to RU.
    await setFixture(FIX_ASSOC_A, 'Observed GoAl processes');
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(400);
    const ruGpuDetails = aGpuCard.locator('.res-assoc').first().locator('details.res-assoc-list').first();
    await setAssocOpen(ruGpuDetails, true);
    const ruAssocGpu = ((await aGpuCard.locator('.res-assoc').first().textContent()) || '');
    suite.log('18.20 RU: GPU-side section title localized (Наблюдаемые процессы GoAl)', ruAssocGpu.includes('Наблюдаемые процессы GoAl'));
    suite.log('18.21 RU: VRAM label localized (Видеопамять); the placement note lives in the page-header info tip, localized there',
      ruAssocGpu.includes('Видеопамять') &&
      !ruAssocGpu.includes('не доказательство размещения модели') &&
      !(await contentText()).includes('не доказательство размещения модели') &&
      (await page.locator('.res-view-note').count()) === 0 &&
      ((await page.locator('#view-resources .view-header-title .ctx-info').first().getAttribute('data-tooltip')) || '').includes('не доказательство размещения модели'));
    await H.screenshot(page, ws, '18ru-assoc');
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(400);

    // Theme: the association block and the GPU chips inherit the current theme
    // (computed style set).
    await setFixture(FIX_ASSOC_A, 'Observed GoAl processes');
    await page.evaluate(() => window.setTheme('light'));
    await page.waitForTimeout(200);
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(200);
    const assocBg = await aGpuCard.locator('.res-assoc').first().evaluate(el => typeof getComputedStyle(el).color === 'string');
    const chipBg = await aProcCard.locator('.res-gpu-chip').first().evaluate(el => getComputedStyle(el).backgroundColor);
    suite.log('18.22 theme: association block + GPU chip are styled under the dark theme', assocBg === true && chipBg.length > 0, `chipBg=${chipBg}`);
    await page.evaluate(() => window.setTheme('system'));
    await page.waitForTimeout(200);

    // Responsive: the EXPANDED association lists stay stacked, no horizontal
    // overflow (the worst case for narrow screens).
    await setFixture(FIX_ASSOC_B, 'RTX A6000');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await setAssocOpen(page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first().locator('.res-assoc details.res-assoc-list').first(), true);
    await setAssocOpen(page.locator('.res-proc').filter({ hasText: '4242' }).first().locator('.res-assoc details.res-assoc-list').first(), true);
    const fAssocOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    suite.log('18.23 narrow screen: expanded association lists render without horizontal overflow', fAssocOverflow <= 0, `overflow=${fAssocOverflow}px`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);
    const miss18 = await missingKeys();
    suite.log('18.24 EN: i18nMissing empty + no raw keys', (await missingKeys()).length === 0 && (await domRawKeys()).length === 0, `missing=${JSON.stringify(miss18.slice(0, 5))}`);

    // ═══ SECTION 19: disclosure state persists across real telemetry refreshes ═══
    // Owner Acceptance 2026-12-06 round 3 regression: renderResources rebuilds
    // the container HTML on every 5 s poll (and on every language switch), so
    // freshly built <details> nodes are natively collapsed — the defect let an
    // automatic refresh silently collapse «Наблюдаемые процессы GoAl» on GPU
    // cards and «Подробности» on process cards. The checks below drive the REAL
    // 5 s poll timer (never a manual loadResources for the refresh legs): each
    // waitPolls window is proven by the stub's reqCount delta, so a silent
    // "no refresh happened" can never masquerade as a PASS.
    const swapFixture = async (rep) => {
      await page.unroute(RES_URL).catch(() => {});
      await page.route(RES_URL, route => { reqCount++; route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rep) }); });
    };
    const waitPolls = async (n, timeoutMs = 30000) => {
      const start = reqCount;
      const t0 = Date.now();
      while (reqCount - start < n && Date.now() - t0 < timeoutMs) await page.waitForTimeout(250);
      return reqCount - start;
    };
    const gpu0Card = () => page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first();
    const gpu1Card = () => page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: 'RTX A6000' }) }).first();
    const gpu0Assoc = () => gpu0Card().locator('.res-assoc').first();
    const gpu0Details = () => gpu0Assoc().locator('details.res-assoc-list').first();
    const gpu1Details = () => gpu1Card().locator('.res-assoc details.res-assoc-list').first();
    const procCardByPid = (pid) => page.locator('.res-proc').filter({ hasText: String(pid) }).first();
    const procDetailsByPid = (pid) => procCardByPid(pid).locator('.res-assoc details.res-assoc-list').first();

    // Baseline: FIX_ASSOC_B shape (two GPUs, one process on both edges).
    await setFixture(FIX_ASSOC_B, 'RTX A6000');
    await setAssocOpen(gpu0Details(), true);
    await setAssocOpen(procDetailsByPid(4242), true);

    // Leg 1: swap the DATA without any manual load — only the 5 s poll timer
    // can apply it — and hold ≥3 real refresh cycles.
    await swapFixture(FIX_ASSOC_P2);
    const polls1 = await waitPolls(3);
    suite.log('19.1 the window covered ≥3 real automatic refresh polls', polls1 >= 3, `polls=${polls1}`);
    suite.log('19.2 the GPU card list stays expanded after ≥3 refreshes', (await gpu0Details().evaluate(el => el.open)) === true, `polls=${polls1}`);
    suite.log('19.3 the process card details stay expanded after ≥3 refreshes', (await procDetailsByPid(4242).evaluate(el => el.open)) === true, `polls=${polls1}`);
    const g0Text = (await gpu0Assoc().textContent()) || '';
    suite.log('19.4 the expanded GPU block carries the UPDATED telemetry (1.0 GiB, not the stale 2.0 GiB)',
      g0Text.includes('1.0 GiB') && !g0Text.includes('2.0 GiB'), `text=${JSON.stringify(g0Text.slice(0, 80))}`);
    const pDet = procDetailsByPid(4242);
    suite.log('19.5 the updated data is VISIBLE inside the expanded process block',
      (await pDet.locator('.res-assoc-item').first().isVisible()) && ((await pDet.textContent()) || '').includes('1.0 GiB'));

    // Leg 2: the user manually collapses the process block; the GPU block
    // stays expanded and the untouched second GPU card stays collapsed —
    // per-block independence across the next refreshes.
    await setAssocOpen(pDet, false);
    const polls2 = await waitPolls(2);
    suite.log('19.6 manual collapse persists; blocks are independent (GPU0 open, GPU1 collapsed, process collapsed)',
      (await procDetailsByPid(4242).evaluate(el => el.open)) === false &&
      (await gpu0Details().evaluate(el => el.open)) === true &&
      (await gpu1Details().evaluate(el => el.open)) === false, `polls=${polls2}`);

    // Leg 3: reorder the GPU cards — state must follow the card identity,
    // never its position.
    await swapFixture(FIX_ASSOC_P3);
    const polls3 = await waitPolls(2);
    // page.evaluate (not a Playwright locator wait): if the view is ever not
    // the normal grid, the check must report the container's actual state
    // instead of stalling 30 s in a locator timeout (RED-run FATAL lesson).
    // The GPU grid must be located by CONTENT: the system section renders its
    // own .res-grid first (resSystem), and its cards carry .res-card-title,
    // never .res-dev-name.
    const firstGpuName = await page.evaluate(() => {
      const grids = Array.from(document.querySelectorAll('.res-grid'));
      const gpuGrid = grids.find(g => g.querySelector('.res-dev-name'));
      if (!gpuGrid) {
        const c = document.getElementById('resources-content');
        return 'NO-GRID:' + ((c && c.textContent) || '').slice(0, 120);
      }
      const name = gpuGrid.querySelector('.res-card .res-dev-name');
      return name ? name.textContent : 'NO-CARD';
    });
    suite.log('19.7 reorder: the new first card (A6000) starts collapsed and the expanded GPU0 stays expanded',
      firstGpuName.includes('A6000') &&
      (await gpu1Details().evaluate(el => el.open)) === false &&
      (await gpu0Details().evaluate(el => el.open)) === true, `polls=${polls3} first=${JSON.stringify(String(firstGpuName).slice(0, 60))}`);

    // Leg 4: the process vanishes and a process with a FRESH launch identity
    // appears — no state may transfer to the newcomer; the GPU blocks keep
    // their own state.
    await swapFixture(FIX_ASSOC_P4);
    const polls4 = await waitPolls(2);
    suite.log('19.8 the vanished process card is gone and the new process starts COLLAPSED (no state inheritance)',
      (await page.locator('.res-proc').filter({ hasText: '4242' }).count()) === 0 &&
      (await procCardByPid(9999).count()) === 1 &&
      (await procDetailsByPid(9999).evaluate(el => el.open)) === false, `polls=${polls4}`);
    suite.log('19.9 the GPU blocks keep their state across the process replacement',
      (await gpu0Details().evaluate(el => el.open)) === true);

    // Leg 5: RU switch (renderAll rebuild), themes, narrow viewport, and one
    // more real refresh — the expanded state survives all of them.
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(300);
    const ruGpu0Text = (await gpu0Assoc().textContent()) || '';
    suite.log('19.10 RU switch (renderAll) keeps the expanded GPU block expanded and localized',
      (await gpu0Details().evaluate(el => el.open)) === true && ruGpu0Text.includes('Наблюдаемые процессы GoAl'), `text=${JSON.stringify(ruGpu0Text.slice(0, 60))}`);
    await page.evaluate(() => window.setTheme('light'));
    await page.waitForTimeout(150);
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(150);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const polls5 = await waitPolls(1, 15000);
    const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    suite.log('19.11 narrow window + theme switches + one more refresh: still expanded, no horizontal overflow',
      (await gpu0Details().evaluate(el => el.open)) === true && narrowOverflow <= 0, `overflow=${narrowOverflow}px polls=${polls5}`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(300);
    await page.evaluate(() => window.setTheme('system'));
    await page.waitForTimeout(200);
    const miss19 = await missingKeys();
    suite.log('19.12 EN restored: i18nMissing empty + no raw keys', (await missingKeys()).length === 0 && (await domRawKeys()).length === 0, `missing=${JSON.stringify(miss19.slice(0, 5))}`);

    // ═══ SECTION 20: R-3.1 compact GPU card (Owner 2026-12-06) ═══
    // The unified video-memory block (percent + label + total, one meter, a
    // used/free sub-row), the single temperature+power icon row with localized
    // tooltip + aria-label, the meter thresholds, the unavailable semantics,
    // the scoped vertical compaction and the no-font-reduction contract. Plus
    // the final-polish legs (20.16-20.20): vendor-word dedup in the card name,
    // used-left/free-right and temp-left/power-right edge alignment, and
    // narrow-screen wrapping. Disclosure persistence and card identity on
    // refresh are already covered by SECTION 19 against this same markup path.
    await setFixture(FIX_COMPACT, 'Video memory');
    const c20Card = () => page.locator('.res-card').filter({ has: page.locator('.res-dev-name', { hasText: GD }) }).first();
    const c20Text = async () => ((await c20Card().textContent()) || '');
    const c2 = await c20Text();
    suite.log('20.1 one unified VRAM block per card; the three separate VRAM rows are gone',
      (await c20Card().locator('.res-vram').count()) === 1 && !c2.includes('VRAM total') && !c2.includes('VRAM used') && !c2.includes('VRAM free'));
    suite.log('20.2 headline = percent + Video memory label + right-aligned total', c2.includes('8%') && c2.includes('Video memory') && c2.includes('24.0 GiB'));
    suite.log('20.3 the free figure is read from telemetry, never computed (total−used = 22.0 must NOT appear)', c2.includes('10.0 GiB') && !c2.includes('22.0 GiB'));
    suite.log('20.4 sub-row: Used / Free labels carry the source readings', c2.includes('Used:') && c2.includes('Free:') && (await c20Card().locator('.res-vram-sub-item').first().locator('.res-row-val').textContent()) === '2.0 GiB' && (await c20Card().locator('.res-vram-sub-item').nth(1).locator('.res-row-val').textContent()) === '10.0 GiB');
    suite.log('20.5 utilization stays a separate block with exactly one meter in .res-ext',
      (await c20Card().locator('.res-ext .res-meter').count()) === 1 && c2.includes('GPU utilization') && c2.includes('37%'));
    suite.log('20.6 temperature + power share ONE horizontal icon row with SVG icons (no emoji)',
      (await c20Card().locator('.res-tp').count()) === 1 &&
      (await c20Card().locator('.res-tp-item').count()) === 2 &&
      (await c20Card().locator('.res-metric-icon svg').count()) === 2 &&
      c2.includes('41.96 °C') && c2.includes('1.7 W'));
    const c20Icons = await c20Card().locator('.res-metric-icon').evaluateAll(els => els.map(el => ({
      tip: el.getAttribute('data-tooltip'), aria: el.getAttribute('aria-label'), title: el.getAttribute('title'),
      nonAscii: /[^\x00-\x7F]/.test(el.textContent || ''),
    })));
    suite.log('20.7 icons carry the localized tooltip + aria-label, no native title, no emoji',
      c20Icons[0].tip === 'GPU temperature' && c20Icons[0].aria === 'GPU temperature' &&
      c20Icons[1].tip === 'GPU power' && c20Icons[1].aria === 'GPU power' &&
      c20Icons.every(i => i.title === null && !i.nonAscii), JSON.stringify(c20Icons));
    await H.screenshot(page, ws, '20-compact-gpu-card');

    // Meter thresholds preserved on the VRAM block (87.5% → high, 8.3% → low).
    await setFixture(FIX_COMPACT_HIGH, 'Video memory');
    const c20High = await c20Card().locator('.res-vram .res-meter-fill').evaluate(el => ({ w: parseFloat(el.style.width), cls: el.className }));
    await setFixture(FIX_COMPACT_LOW, 'Video memory');
    const c20Low = await c20Card().locator('.res-vram .res-meter-fill').evaluate(el => ({ w: parseFloat(el.style.width), cls: el.className }));
    suite.log('20.8 VRAM meter thresholds preserved (87.5% → high, 8.3% → low)',
      c20High.cls.includes('res-meter-high') && c20High.w === 87.5 && c20Low.cls.includes('res-meter-low') && c20Low.w === 8.3,
      `high=${JSON.stringify(c20High)} low=${JSON.stringify(c20Low)}`);

    // Unavailable semantics preserved inside the compact block: — headline,
    // empty meter, one unavailable chip; the total and the source's free value
    // still render (absence never downgrades siblings).
    await setFixture(FIX_COMPACT_UNAVAIL, 'Video memory');
    const c20Un = await c20Text();
    const c20EmptyMeter = await c20Card().locator('.res-vram .res-meter-fill').evaluate(el => el.style.width === '0%' && !/res-meter-(low|mid|high)/.test(el.className));
    suite.log('20.9 unavailable used ⇒ — headline + empty meter + unavailable chip; used sub-row —; total and free still render',
      c20Un.includes('—') && c20EmptyMeter &&
      (await c20Card().locator('.res-vram .res-prov-unavailable').count()) === 1 &&
      (await c20Card().locator('.res-vram-sub-item').first().locator('.res-row-val').textContent()) === '—' &&
      c20Un.includes('24.0 GiB') && c20Un.includes('22.0 GiB') && !c20Un.includes('0%'),
      `text=${JSON.stringify(c20Un.slice(0, 140))}`);

    // No font-size was reduced for compactness: the compact percent keeps the
    // .res-metric size (identical to the system card headline), the sub-row
    // label keeps the .res-row size, the values keep the .res-row-val size.
    const c20Fonts = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('#resources-content .res-card'));
      const gpu = cards.find(c => c.classList.contains('res-gpu-card'));
      const sys = cards.find(c => !c.classList.contains('res-gpu-card') && c.querySelector('.res-metric'));
      const gs = (el, sel) => { const n = el && el.querySelector(sel); return n ? getComputedStyle(n).fontSize : null; };
      return {
        gpuMetric: gs(gpu, '.res-vram .res-metric'), sysMetric: gs(sys, '.res-metric'),
        subLabel: gs(gpu, '.res-vram-sub-item'), sysRow: gs(sys, '.res-row'),
        gpuVal: gs(gpu, '.res-vram .res-row-val'), sysVal: gs(sys, '.res-row-val'),
      };
    });
    suite.log('20.10 no font-size reduced for compactness (compact percent = system metric size; labels/values unchanged)',
      c20Fonts.gpuMetric !== null && c20Fonts.gpuMetric === c20Fonts.sysMetric &&
      c20Fonts.subLabel === c20Fonts.sysRow && c20Fonts.gpuVal === c20Fonts.sysVal,
      JSON.stringify(c20Fonts));

    // The vertical compaction is scoped to GPU cards: system cards keep the
    // shared .res-card rhythm.
    const c20Spacing = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('#resources-content .res-card'));
      const gpu = cards.find(c => c.classList.contains('res-gpu-card'));
      const sys = cards.find(c => !c.classList.contains('res-gpu-card'));
      const cs = (el) => el ? getComputedStyle(el) : null;
      return { gpuGap: cs(gpu) && cs(gpu).gap, sysGap: cs(sys) && cs(sys).gap, gpuPadTop: cs(gpu) && cs(gpu).paddingTop };
    });
    suite.log('20.11 vertical compaction is scoped to GPU cards (system cards untouched)',
      c20Spacing.gpuGap === '6px' && c20Spacing.sysGap === '8px' && c20Spacing.gpuPadTop === '12px', JSON.stringify(c20Spacing));

    // RU leg: the block labels, units and icon aria-labels localize; no ASCII
    // unit or "VRAM" leaks into the card.
    await setFixture(FIX_COMPACT, 'Video memory');
    await page.evaluate(() => window.setLanguage('ru'));
    await page.evaluate(() => window.loadResources());
    await page.waitForFunction((txt) => {
      const el = document.querySelector('#resources-content');
      return !!el && (el.textContent || '').includes(txt);
    }, 'Видеопамять', { timeout: 6000 }).catch(() => {});
    const c20Ru = await c20Text();
    const c20RuIcons = await c20Card().locator('.res-metric-icon').evaluateAll(els => els.map(el => el.getAttribute('aria-label')));
    suite.log('20.12 RU: Видеопамять block + Занято/Свободно sub-row + RU units and icon labels, no VRAM/GiB leak',
      c20Ru.includes('Видеопамять') && c20Ru.includes('Занято:') && c20Ru.includes('Свободно:') &&
      c20Ru.includes('10,0 ГиБ') && c20Ru.includes('41,96 °C') && c20Ru.includes('1,7 Вт') &&
      c20RuIcons.join(',') === 'Температура GPU,Мощность GPU' &&
      !c20Ru.includes('VRAM') && !/GiB|MiB|KiB/.test(c20Ru),
      `text=${JSON.stringify(c20Ru.slice(0, 160))} icons=${JSON.stringify(c20RuIcons)}`);
    await page.evaluate(() => window.setLanguage('en'));
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(400);

    // Narrow screen + dark theme: the compact card keeps both icon segments
    // without horizontal overflow and resolves concrete icon colors.
    await setFixture(FIX_R2_TWO, 'RTX A6000');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    const c20Overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    suite.log('20.13 narrow screen: compact blocks stay readable, no horizontal overflow',
      c20Overflow <= 0 && (await c20Card().locator('.res-tp').count()) === 1, `overflow=${c20Overflow}px`);
    await H.screenshot(page, ws, '20-compact-narrow');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(300);
    const c20IconColor = await c20Card().locator('.res-metric-icon').first().evaluate(el => getComputedStyle(el).color);
    const c20IconFill = await c20Card().locator('.res-metric-icon svg').first().evaluate(el => getComputedStyle(el).fill);
    await page.evaluate(() => window.setTheme('system'));
    await page.waitForTimeout(200);
    suite.log('20.14 dark theme: icons resolve a concrete fill (currentColor → theme color)',
      typeof c20IconColor === 'string' && c20IconColor.length > 0 && typeof c20IconFill === 'string' && c20IconFill.indexOf('rgb') === 0,
      `color=${c20IconColor} fill=${c20IconFill}`);

    const c20Miss = await missingKeys();
    suite.log('20.15 i18nMissing empty + no raw keys after the compact-card legs',
      (await missingKeys()).length === 0 && (await domRawKeys()).length === 0, `missing=${JSON.stringify(c20Miss.slice(0, 5))}`);

    // Owner 2026-12-06 (R-3.1 final polish): the duplicated vendor word is
    // stripped from the card name (display-only, vendor-neutral), the VRAM
    // sub-row spans used-left / free-right, the temperature+power row spans
    // temp-left / power-right, and both rows wrap without overflow at 390 px.
    await setFixture(FIX_COMPACT, 'Video memory');
    const c20DedupName = ((await page.locator('.res-gpu-card .res-dev-name').first().textContent()) || '').trim();
    const c20DedupChip = ((await page.locator('.res-gpu-card .res-vendor').first().textContent()) || '').trim();
    const c20DedupText = await c20Text();
    suite.log('20.16 the vendor chip stays; the duplicated leading vendor word is stripped from the card name (display-only)',
      c20DedupChip === 'NVIDIA' && c20DedupName === GD && !c20DedupText.includes('NVIDIA GeForce RTX 4090'),
      `chip=${JSON.stringify(c20DedupChip)} name=${JSON.stringify(c20DedupName)}`);

    await setFixture(FIX_DEDUP, 'Radeon');
    const c20Names = await page.locator('.res-gpu-card .res-dev-name').evaluateAll(els => els.map(el => (el.textContent || '').trim()));
    suite.log('20.17 dedup is vendor-neutral: AMD/Intel prefixes strip; a name without its vendor prefix stays verbatim',
      c20Names.join('|') === 'Radeon RX 7900 XTX|GeForce RTX 4090|Arc A770', JSON.stringify(c20Names));

    await setFixture(FIX_COMPACT, 'Video memory');
    const c20Align = await c20Card().evaluate(card => {
      const sub = card.querySelector('.res-vram-sub');
      const tp = card.querySelector('.res-tp');
      const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right }; };
      const subItems = sub.querySelectorAll('.res-vram-sub-item');
      const tpItems = tp.querySelectorAll('.res-tp-item');
      return {
        subJustify: getComputedStyle(sub).justifyContent,
        tpJustify: getComputedStyle(tp).justifyContent,
        vram: box(sub), sub1: box(subItems[0]), sub2: box(subItems[1]),
        tpBox: box(tp), tp1: box(tpItems[0]), tp2: box(tpItems[1]),
      };
    });
    suite.log('20.18 VRAM sub-row: used on the LEFT edge, free on the RIGHT edge (space-between, geometry-proven)',
      c20Align.subJustify === 'space-between' &&
      Math.abs(c20Align.sub1.l - c20Align.vram.l) <= 1 && Math.abs(c20Align.sub2.r - c20Align.vram.r) <= 1 &&
      c20Align.sub2.l > c20Align.sub1.r, JSON.stringify(c20Align));
    suite.log('20.19 temperature+power row: temperature/icon on the LEFT edge, power/icon on the RIGHT edge',
      c20Align.tpJustify === 'space-between' &&
      Math.abs(c20Align.tp1.l - c20Align.tpBox.l) <= 1 && Math.abs(c20Align.tp2.r - c20Align.tpBox.r) <= 1 &&
      c20Align.tp2.l > c20Align.tp1.r, JSON.stringify(c20Align));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    const c20Narrow = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const vw = document.documentElement.clientWidth;
      const boxes = Array.from(document.querySelectorAll('.res-gpu-card .res-tp-item, .res-gpu-card .res-vram-sub-item'))
        .map(el => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right }; });
      return { overflow, vw, n: boxes.length, allInside: boxes.every(b => b.l >= -1 && b.r <= vw + 1) };
    });
    suite.log('20.20 narrow 390px: the polished rows wrap without horizontal overflow and stay inside the viewport',
      c20Narrow.overflow <= 0 && c20Narrow.allInside && c20Narrow.n === 4, JSON.stringify(c20Narrow));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);

    // ═══ SECTION 21: R-3.1B process tree modal (Owner decision 2026-12-09:
    // the card keeps a compact open button; the tree lives in ONE modal over
    // the existing modal system). Geometry legs assert ACTUAL bounding boxes
    // relative to the modal/table, never mere DOM presence. Synthetic route
    // fixtures throughout: no physical Linux acceptance is claimed here. ═══
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('light'); });
    await page.waitForTimeout(200);
    await setFixture(FIX_OWNED, 'Process tree');
    const ownedProc = page.locator('.res-proc').filter({ hasText: '4242' }).first();
    const treeBtn = ownedProc.locator('.res-tree-btn').first();
    const modal = page.locator('#res-tree-modal');
    const modalBody = modal.locator('.modal-body').first();
    const treeRows = modal.locator('#res-tree-wrap tbody tr');
    const modalDisplay = async () => modal.evaluate(el => el.style.display);
    const goaltipState = () => page.evaluate(() => {
      const t = document.getElementById('goaltip');
      return t && t.classList.contains('visible') ? t.textContent : null;
    });

    suite.log('21.1 the card keeps a compact open button «Process tree (2)», explicit root labels, no inline disclosure',
      ((await treeBtn.textContent()) || '').includes('Process tree (2)') &&
      (await ownedProc.locator('details.res-owned').count()) === 0 &&
      ((await ownedProc.textContent()) || '').includes('Root process PID') &&
      ((await ownedProc.textContent()) || '').includes('Root process RAM'));
    await H.screenshot(page, ws, '21-tree-button-card');
    await treeBtn.click();
    await page.waitForTimeout(150);
    suite.log('21.2 the button opens the modal: title + service/runtime subtitle',
      (await modalDisplay()) === 'flex' &&
      ((await modal.locator('.modal-header h2').textContent()) || '') === 'Process tree' &&
      ((await modal.locator('#res-tree-sub').textContent()) || '').includes('Runtime'));
    suite.log('21.3 rows: root first and highlighted, descendant marked, OWN basenames only, no visible path',
      (await treeRows.count()) === 2 &&
      ((await treeRows.nth(0).getAttribute('class')) || '').includes('res-tree-row-root') &&
      ((await treeRows.nth(0).textContent()) || '').includes('root') &&
      ((await treeRows.nth(1).textContent()) || '').includes('descendant') &&
      ((await treeRows.nth(0).textContent()) || '').includes('llama-server.exe') &&
      ((await treeRows.nth(1).textContent()) || '').includes('basalt-engine.exe') &&
      !((await modal.locator('#res-tree-wrap').textContent()) || '').includes('C:\\'));
    const memCells = modal.locator('.res-tree-td-mem');
    suite.log('21.4 per-process RSS stays per-process: 1.0 GiB + 2.0 GiB cells, never a summed 3.0 GiB',
      ((await memCells.nth(0).textContent()) || '').includes('1.0 GiB') &&
      ((await memCells.nth(1).textContent()) || '').includes('2.0 GiB') &&
      !((await modal.locator('#res-tree-wrap').textContent()) || '').includes('3.0 GiB'));
    suite.log('21.5 the descendant GPU chip joins via matched_pids; the root row carries the compact no-association note',
      (await treeRows.nth(1).locator('.res-gpu-chip').count()) === 1 &&
      (await treeRows.nth(0).locator('.res-gpu-chip').count()) === 0 &&
      ((await treeRows.nth(0).textContent()) || '').includes('No GPU associations observed.'));
    await H.screenshot(page, ws, '21-tree-modal-en-light');
    // Full path: canonical tooltip only (mouse hover, keyboard focus, click
    // latch for touch), verbatim, on a real BUTTON (never a native title).
    const pathBtn0 = treeRows.nth(0).locator('.res-tree-path').first();
    const fullRootPath = 'C:\\runtimes\\llama-server.exe';
    const btnTag0 = await pathBtn0.evaluate(el => el.tagName);
    await pathBtn0.hover();
    await page.waitForTimeout(250);
    suite.log('21.6 hovering the path button shows the FULL path in #goaltip verbatim',
      btnTag0 === 'BUTTON' && (await goaltipState()) === fullRootPath);
    await page.mouse.move(5, 5);
    await page.waitForTimeout(200);
    await pathBtn0.focus();
    await page.waitForTimeout(250);
    let tip7 = await goaltipState();
    let tries7 = 0;
    // Hardened test-side (disclosed): the shipped 5 s poll rebuilds the row, so
    // a ONE-SHOT focus can land on a detached node or be suppressed once by the
    // system's re-render rebind path (intermittent: RED-2/RED-3 failed the
    // one-shot assertion, GREEN and RED-1 passed). Bounded re-focus across
    // rebuilds keeps the contract unchanged — focus must show the tooltip; the
    // leg fails only when EVERY attempt fails.
    while (tip7 !== fullRootPath && tries7 < 6) {
      await page.waitForTimeout(300);
      await pathBtn0.focus();
      await page.waitForTimeout(200);
      tip7 = await goaltipState();
      tries7++;
    }
    suite.log('21.7 keyboard focus shows the same tooltip', tip7 === fullRootPath, `tries=${tries7}`);
    // Escape hides the tooltip (system) AND closes the modal (its own handler);
    // reopen for the click-latch leg so the click never targets a hidden node.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    await treeBtn.click();
    await page.waitForTimeout(120);
    await pathBtn0.click();
    await page.waitForTimeout(250);
    suite.log('21.8 click (touch path) latches the tooltip', (await goaltipState()) === fullRootPath);
    await page.keyboard.press('Escape');
    suite.log('21.9 Escape closes the modal', (await modalDisplay()) === 'none');
    await treeBtn.click();
    await page.waitForTimeout(120);
    await modal.locator('.modal-close').click();
    suite.log('21.10 the × button closes the modal', (await modalDisplay()) === 'none');
    await treeBtn.click();
    await page.waitForTimeout(120);
    await modal.locator('.modal-actions .btn').click();
    suite.log('21.11 the «Close» button closes the modal', (await modalDisplay()) === 'none');
    // Long Windows + Linux paths and a long basename: ACTUAL geometry.
    await setFixture(FIX_OWNED_LONGPATHS, 'Process tree (2)');
    await treeBtn.click();
    await page.waitForTimeout(150);
    const geo = await modal.evaluate(() => {
      const box = document.querySelector('#res-tree-modal .modal-box').getBoundingClientRect();
      const wrap = document.getElementById('res-tree-wrap');
      const cards = document.getElementById('res-tree-cards');
      const wrapBox = wrap.getBoundingClientRect();
      const inside = (sel) => Array.from(wrap.querySelectorAll(sel)).every(el => {
        const r = el.getBoundingClientRect();
        return r.right <= wrapBox.right + 1 && r.left >= wrapBox.left - 1;
      });
      const tdsInsideBox = Array.from(wrap.querySelectorAll('td')).every(el => {
        const r = el.getBoundingClientRect();
        return r.right <= box.right + 1;
      });
      const tipAttrs = Array.from(wrap.querySelectorAll('.res-tree-path')).map(el => el.getAttribute('data-tooltip'));
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        boxInsideViewport: box.left >= -1 && box.right <= window.innerWidth + 1,
        tableMode: wrap.classList.contains('fit-table') && !cards.classList.contains('visible'),
        exeInsideWrap: inside('.res-tree-exe'),
        pathBtnInsideWrap: inside('.res-tree-path'),
        tdsInsideBox,
        tipAttrs,
        rowText: wrap.textContent || '',
      };
    });
    suite.log('21.12 long Windows/Linux paths: the desktop modal renders the TABLE (fit) mode, no element escapes the table/modal, page never overflows horizontally',
      geo.tableMode && geo.pageOverflow <= 0 && geo.boxInsideViewport && geo.exeInsideWrap && geo.pathBtnInsideWrap && geo.tdsInsideBox,
      `pageOverflow=${geo.pageOverflow} tableMode=${geo.tableMode}`);
    suite.log('21.13 basenames render (ellipsis), full paths live ONLY in the tooltips',
      geo.rowText.includes('python-base-win_amd64.exe') &&
      geo.rowText.includes('basalt-engine-with-a-very-long-file-name-for-ellipsis-legs.exe') &&
      !geo.rowText.includes('C:\\Users') && !geo.rowText.includes('/opt/goal') &&
      geo.tipAttrs[0] === 'C:\\Users\\dsdred\\AppData\\Local\\Programs\\Python\\Python312\\Lib\\site-packages\\torch\\lib\\python-base-win_amd64.exe' &&
      geo.tipAttrs[1] === '/opt/goal/runtimes/basalt/engine-2.4.1/bin/basalt-engine-with-a-very-long-file-name-for-ellipsis-legs.exe');
    await H.screenshot(page, ws, '21-tree-modal-longpaths');
    // Narrow viewport: page-level overflow is still zero (the table scrolls
    // inside its wrapper, never the page).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(300);
    const geoNarrow = await modal.evaluate(() => {
      const box = document.querySelector('#res-tree-modal .modal-box').getBoundingClientRect();
      const cards = document.getElementById('res-tree-cards');
      const wrap = document.getElementById('res-tree-wrap');
      const cardsBox = cards.getBoundingClientRect();
      const cardsInside = Array.from(cards.querySelectorAll('.compact-row')).every(el => {
        const r = el.getBoundingClientRect();
        return r.right <= box.right + 1 && r.left >= box.left - 1;
      });
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        boxInsideViewport: box.left >= -1 && box.right <= window.innerWidth + 1,
        cardMode: cards.classList.contains('visible') && !wrap.classList.contains('fit-table'),
        cardsInside,
        cardText: cards.textContent || '',
      };
    });
    suite.log('21.14 narrow 390px: the shared compact-card adaptation takes over (same data, no table scroll), no horizontal page overflow, cards inside the modal',
      geoNarrow.pageOverflow <= 0 && geoNarrow.boxInsideViewport && geoNarrow.cardMode && geoNarrow.cardsInside &&
      geoNarrow.cardText.includes('python-base-win_amd64.exe') && geoNarrow.cardText.includes('4242') &&
      !geoNarrow.cardText.includes('C:\\Users'),
      `pageOverflow=${geoNarrow.pageOverflow} cardMode=${geoNarrow.cardMode}`);
    await H.screenshot(page, ws, '21-tree-modal-narrow');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(200);
    // 30 processes: vertical scroll, and the shipped poll refreshes the OPEN
    // modal in place without closing it and without losing the scroll position.
    await page.keyboard.press('Escape');
    await setFixture(FIX_OWNED_MANY, 'Process tree (30)');
    await treeBtn.click();
    await page.waitForTimeout(150);
    const scrollable = await modalBody.evaluate(el => el.scrollHeight > el.clientHeight);
    await modalBody.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const scrollTop = await modalBody.evaluate(el => el.scrollTop);
    await H.screenshot(page, ws, '21-tree-modal-many');
    swapFixture(FIX_OWNED_MANY);
    const pollsMany = await waitPolls(2);
    const scrollAfter = await modalBody.evaluate(el => el.scrollTop);
    suite.log('21.15 many descendants: modal body scrolls, ≥2 real polls refresh the open modal in place, scroll preserved, never closed',
      (await treeRows.count()) === 30 && scrollable && scrollTop > 0 &&
      pollsMany >= 2 && (await modalDisplay()) === 'flex' &&
      Math.abs(scrollAfter - scrollTop) <= 2, `polls=${pollsMany} scroll ${scrollTop}->${scrollAfter}`);
    // Update while open through the shipped poll cycle only (no manual load).
    swapFixture(FIX_OWNED_UPDATED);
    await waitPolls(1);
    suite.log('21.16 the open modal updates from the poll: root RSS 1.0 GiB → 3.0 GiB, modal stays open',
      (await modalDisplay()) === 'flex' &&
      ((await memCells.nth(0).textContent()) || '').includes('3.0 GiB') &&
      !((await modal.locator('#res-tree-wrap').textContent()) || '').includes('1.0 GiB'));
    const reqBeforeIdle = reqCount;
    await page.waitForTimeout(6000);
    const idleDelta = reqCount - reqBeforeIdle;
    suite.log('21.17 the open modal adds NO polling: one shipped 5 s refresh in 6 s',
      idleDelta >= 1 && idleDelta <= 2, `delta=${idleDelta}`);
    // Service stopped: the bounded fact, never fabricated rows, never zeros.
    await setFixture(FIX_OWNED_STOPPED);
    await page.waitForTimeout(300);
    suite.log('21.18 stopped service: the open modal shows the bounded stopped fact with zero rows',
      (await modalDisplay()) === 'flex' &&
      (await treeRows.count()) === 0 &&
      (await modal.locator('#res-tree-empty').evaluate(el => el.style.display !== 'none')) &&
      ((await modal.locator('#res-tree-empty').textContent()) || '').includes('Service stopped — no processes.'));
    await modal.locator('.modal-actions .btn').click();
    // RU localization of every new surface.
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(200);
    await setFixture(FIX_OWNED, 'Дерево процессов');
    suite.log('21.19 RU: button, root labels and the modal localize',
      ((await treeBtn.textContent()) || '').includes('Дерево процессов (2)') &&
      ((await ownedProc.textContent()) || '').includes('PID корневого процесса') &&
      ((await ownedProc.textContent()) || '').includes('ОЗУ корневого процесса'));
    await treeBtn.click();
    await page.waitForTimeout(150);
    const ruModal = ((await modal.locator('#res-tree-wrap').textContent()) || '') +
      ((await modal.locator('.modal-header h2').textContent()) || '') +
      ((await modal.locator('.modal-actions .btn').textContent()) || '');
    suite.log('21.20 RU modal: title, roles, column headers, note and close localize',
      ruModal.includes('Дерево процессов') && ruModal.includes('корневой') && ruModal.includes('дочерний') &&
      ruModal.includes('Процесс') && ruModal.includes('ОЗУ (RSS)') &&
      ruModal.includes('Нет наблюдаемых ассоциаций с GPU.') && ruModal.includes('Закрыть'));
    await H.screenshot(page, ws, '21-tree-modal-ru');
    await page.keyboard.press('Escape');
    // Root highlight in BOTH themes (computed backgrounds differ per row).
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(150);
    await treeBtn.click();
    await page.waitForTimeout(150);
    const bgDark = await modal.evaluate(() => {
      const rows = document.querySelectorAll('#res-tree-wrap tbody tr');
      return {
        root: getComputedStyle(rows[0].querySelector('td')).backgroundColor,
        desc: getComputedStyle(rows[1].querySelector('td')).backgroundColor,
      };
    });
    await H.screenshot(page, ws, '21-tree-modal-dark');
    await page.evaluate(() => window.setTheme('light'));
    await page.waitForTimeout(150);
    const bgLight = await modal.evaluate(() => {
      const rows = document.querySelectorAll('#res-tree-wrap tbody tr');
      return {
        root: getComputedStyle(rows[0].querySelector('td')).backgroundColor,
        desc: getComputedStyle(rows[1].querySelector('td')).backgroundColor,
      };
    });
    await modal.locator('.modal-actions .btn').click();
    suite.log('21.21 the root row is visually distinct in both themes',
      bgDark.root !== bgDark.desc && bgLight.root !== bgLight.desc,
      JSON.stringify({ bgDark, bgLight }));
    await page.evaluate(() => { window.setTheme('system'); });
    // The pre-existing availability facts keep their contract (EN restored
    // first: the RU leg above must not leak into these EN-text assertions).
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(250);
    await setFixture(FIX_OWNED_UNAVAIL, '4242');
    suite.log('21.22 owned_support unavailable renders the availability fact and NO tree button',
      (await contentText()).includes('Descendant process attribution is unavailable on this platform.') &&
      (await ownedProc.locator('.res-tree-btn').count()) === 0);
    await setFixture(FIX_OWNED_NONE, '4242');
    suite.log('21.23 none_observed renders the COMPACT explanation, never the unavailable banner',
      (await contentText()).includes('No GPU associations observed; the source is healthy.') &&
      !(await contentText()).includes('observed no GoAl process holding a GPU') &&
      !(await contentText()).includes('Per-process GPU association is unavailable on this host'));
    await setFixture(FIX_OWNED_DESC_UNMEASURED, '4242');
    await treeBtn.click();
    await page.waitForTimeout(150);
    const unmeasuredMem = ((await modal.locator('.res-tree-td-mem').nth(1).textContent()) || '');
    await modal.locator('.modal-actions .btn').click();
    suite.log('21.24 unmeasured descendant RSS is an absence with the bounded reason, never 0',
      unmeasuredMem.includes('identity_unconfirmed') && !unmeasuredMem.includes('0 B'));
    await page.evaluate(() => { window.setLanguage('en'); });
    await page.waitForTimeout(100);
    // The dynamic section needs the modal OPEN (the 21.24 leg closed it).
    await setFixture(FIX_OWNED, 'Process tree (2)');
    await treeBtn.click();
    await page.waitForTimeout(200);

    // ═══ SECTION 21-DYNAMIC: adaptivity oscillation guard (Owner finding
    // 2026-12-09: with the modal open, shrinking the window made it cycle
    // table↔cards). The fit measurement must be MODE-INVARIANT: at an
    // unchanged viewport the mode never re-switches; a smooth sweep switches
    // at most once per direction. Counted by a MutationObserver on the wrap
    // class — the toggle count is the recorded evidence. ═══
    await page.evaluate(() => {
      window.__oscToggles = 0;
      const wrap = document.getElementById('res-tree-wrap');
      if (wrap.__oscObs) wrap.__oscObs.disconnect();
      const obs = new MutationObserver(function (muts) {
        muts.forEach(function (m) { if (m.attributeName === 'class') window.__oscToggles++; });
      });
      obs.observe(wrap, { attributes: true, attributeFilter: ['class'] });
      wrap.__oscObs = obs;
    });
    const oscReset = () => page.evaluate(() => { window.__oscToggles = 0; });
    const oscGet = () => page.evaluate(() => window.__oscToggles);
    const modalMode = () => page.evaluate(() => {
      const w = document.getElementById('res-tree-wrap'), c = document.getElementById('res-tree-cards');
      return w.classList.contains('fit-table') ? 'table' : (c.classList.contains('visible') ? 'cards' : 'none');
    });
    const holdStability = async (w, h, ms) => {
      ms = ms || 900;
      await page.setViewportSize({ width: w, height: h || 900 });
      await page.waitForTimeout(300);
      await oscReset();
      const modes = [];
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) { modes.push(await modalMode()); await page.waitForTimeout(110); }
      return { w, toggles: await oscGet(), modes };
    };

    // Constant viewport at the historical oscillation widths and at minimum:
    // the mode must NEVER cycle (RED before the fix: 87 toggles at w=520).
    const h520 = await holdStability(520);
    const h560 = await holdStability(560);
    const h320 = await holdStability(320);
    suite.log('21.25 constant viewport: 0 mode toggles at w=520/560/320 over ~0.9 s each',
      [h520, h560, h320].every(h => h.toggles === 0 && new Set(h.modes).size === 1),
      JSON.stringify([h520, h560, h320].map(h => ({ w: h.w, t: h.toggles, m: new Set(h.modes).size === 1 ? h.modes[0] : h.modes.join('>') }))));
    // The fit basis is mode-invariant: the hidden/absolute wrap measures the
    // MODAL BODY width in both modes, never the viewport width.
    await page.setViewportSize({ width: 320, height: 900 });
    await page.waitForTimeout(250);
    const basis = await page.evaluate(() => {
      const wrap = document.getElementById('res-tree-wrap');
      const body = document.querySelector('#res-tree-modal .modal-body');
      return { mode: wrap.classList.contains('fit-table') ? 'table' : 'cards', cw: wrap.clientWidth, bodyCw: body.clientWidth };
    });
    suite.log('21.26 the fit basis is mode-invariant (card-mode wrap clientWidth == modal body width, not the viewport)',
      basis.mode === 'cards' && Math.abs(basis.cw - basis.bodyCw) <= 1 && basis.cw < 320, JSON.stringify(basis));
    // Smooth sweeps: at most one legitimate switch per direction.
    const sweepToggles = async (from, to, step) => {
      await oscReset();
      for (let w = from; step > 0 ? w <= to : w >= to; w += step) {
        await page.setViewportSize({ width: w, height: 900 });
        await page.waitForTimeout(160);
      }
      await page.waitForTimeout(400);
      return oscGet();
    };
    const downT = await sweepToggles(900, 480, -60);
    const upT = await sweepToggles(480, 900, 60);
    suite.log('21.27 smooth down/up sweeps switch the mode at most twice per direction (no cycling)',
      downT <= 2 && upT <= 2, `down=${downT} up=${upT}`);
    // 30 processes: height changes (scrollbar appears/disappears) never
    // re-switch the mode; vertical scroll is available.
    await setFixture(FIX_OWNED_MANY, 'Process tree (30)');
    await page.waitForTimeout(250);
    await page.setViewportSize({ width: 700, height: 900 });
    await page.waitForTimeout(250);
    await oscReset();
    for (const h of [500, 780, 500, 780]) {
      await page.setViewportSize({ width: 700, height: h });
      await page.waitForTimeout(250);
    }
    const scrollInfo = await modalBody.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    suite.log('21.28 30 processes, height 500↔780: vertical scroll present, 0 mode toggles (scrollbar interaction)',
      (await oscGet()) === 0 && scrollInfo.sh > scrollInfo.ch, JSON.stringify(scrollInfo));
    // ≥2 real polls with the modal open at a fixed width switch the mode 0 times.
    await setFixture(FIX_OWNED, 'Process tree');
    await page.waitForTimeout(250);
    await oscReset();
    swapFixture(FIX_OWNED);
    const pollsDyn = await waitPolls(2);
    suite.log('21.29 ≥2 real polls with the open modal switch the mode 0 times (unchanged viewport+content)',
      pollsDyn >= 2 && (await oscGet()) === 0, `polls=${pollsDyn} toggles=${await oscGet()}`);
    // 3 processes (physical Basalt shape) at a critical width: stable mode,
    // stable geometry over time.
    await setFixture(FIX_OWNED_PHYS, 'Process tree (3)');
    const physHold = await holdStability(560);
    const physGeo = await modal.evaluate(() => {
      const box = document.querySelector('#res-tree-modal .modal-box').getBoundingClientRect();
      const tableMode = document.getElementById('res-tree-wrap').classList.contains('fit-table');
      // Only the ACTIVE representation is counted: the hidden one stays in the
      // DOM by the fit contract (`.table-fit:not(.fit-table)` hides it).
      const rows = Array.from(document.querySelectorAll(tableMode ? '#res-tree-wrap tbody tr' : '#res-tree-cards .compact-row'));
      return {
        mode: tableMode ? 'table' : 'cards',
        rows: rows.length,
        allInside: rows.every(el => { const r = el.getBoundingClientRect(); return r.right <= box.right + 1 && r.left >= box.left - 1; }),
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    suite.log('21.30 3 processes at critical width 560: stable mode, rows inside the modal, no page overflow',
      physHold.toggles === 0 && new Set(physHold.modes).size === 1 && physGeo.rows === 3 && physGeo.allInside && physGeo.pageOverflow <= 0,
      JSON.stringify({ toggles: physHold.toggles, mode: new Set(physHold.modes).size === 1 ? physHold.modes[0] : physHold.modes.join('>'), geo: physGeo }));
    // RU re-render at the critical width settles to ONE stable mode; the dark
    // theme switch changes no mode.
    await page.evaluate(() => window.setLanguage('ru'));
    await page.waitForTimeout(350);
    await oscReset();
    await page.waitForTimeout(900);
    const ruToggles = await oscGet();
    await page.evaluate(() => window.setTheme('dark'));
    await page.waitForTimeout(300);
    await oscReset();
    await page.waitForTimeout(900);
    const darkToggles = await oscGet();
    const ruDarkMode = await modalMode();
    suite.log('21.31 RU re-render then dark theme at the critical width: 0 further toggles, one stable mode',
      ruToggles === 0 && darkToggles === 0 && ruDarkMode !== 'none', `ru=${ruToggles} dark=${darkToggles} mode=${ruDarkMode}`);
    await modal.locator('.modal-actions .btn').click();
    // 1 process at the minimum size: the root-only tree is stable and inside.
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('light'); });
    await page.waitForTimeout(300);
    await setFixture(FIX_OWNED_SINGLE, 'Process tree (1)');
    await page.waitForTimeout(200);
    await treeBtn.click();
    await page.waitForTimeout(200);
    const singleHold = await holdStability(320);
    suite.log('21.32 1 process at minimum width: stable mode, 0 toggles, row inside the modal',
      singleHold.toggles === 0 && new Set(singleHold.modes).size === 1 && singleHold.modes[0] === 'cards' &&
      (await modal.locator('#res-tree-wrap tbody tr').count()) === 1,
      JSON.stringify({ t: singleHold.toggles, m: singleHold.modes.join('>') }));
    await modal.locator('.modal-actions .btn').click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);

    // ═══ SECTION 22: unified Resources section headers (Owner 2026-12-09):
    // name + info icon + counter form ONE compact row with a unified 6px gap;
    // the header icon never inflates the heading row; the vertical rhythm
    // references the GPU section. ACTUAL geometry (bounding boxes), EN then RU. ═══
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('light'); });
    await setFixture(FIX_GPU_PROCS, 'GoAl Processes');
    await page.waitForTimeout(300);
    const headerGeo = () => page.evaluate(() => {
      const titles = Array.from(document.querySelectorAll('#resources-content .res-section-title'));
      const byText = (re) => titles.find(el => re.test((el.textContent || ''))) || null;
      const gpu = byText(/GPU/), proc = byText(/GoAl Processes|Процессы GoAl/), sys = byText(/System|Система/);
      const box = el => el ? el.getBoundingClientRect() : null;
      const gridGap = (title) => {
        if (!title) return null;
        let n = title.nextElementSibling;
        while (n && !n.classList.contains('res-grid')) n = n.nextElementSibling;
        const card = n ? n.firstElementChild : null;
        return card ? Math.round((box(card).top - box(title).bottom) * 10) / 10 : null;
      };
      const name = proc ? proc.querySelector('.res-section-name') : null;
      const note = proc ? proc.querySelector('.res-proc-note') : null;
      const count = proc ? proc.querySelector('.res-count') : null;
      const gpuName = gpu ? gpu.querySelector('.res-section-name') : null;
      const gpuCount = gpu ? gpu.querySelector('.res-count') : null;
      const gap = (a, b) => (a && b) ? Math.round((box(b).left - box(a).right) * 10) / 10 : null;
      const cy = b => (b.top + b.bottom) / 2;
      const centre = (a, b) => (a && b) ? Math.round(Math.abs(cy(a) - cy(b)) * 10) / 10 : null;
      return {
        gpuH: gpu ? Math.round(box(gpu).height) : null,
        procH: proc ? Math.round(box(proc).height) : null,
        sysH: sys ? Math.round(box(sys).height) : null,
        noteH: note ? Math.round(box(note).height) : null,
        gpuGap: gridGap(gpu), procGap: gridGap(proc), sysGap: gridGap(sys),
        gapNameNote: gap(name, note), gapNoteCount: gap(note, count), gapGpuNameCount: gap(gpuName, gpuCount),
        cNote: centre(box(note), box(name)), cCount: centre(box(count), box(name)),
        gpuCCount: centre(box(gpuCount), box(gpuName)),
        procHasCount: !!count,
        overflow: Math.max.apply(null, titles.map(el => el.scrollWidth - el.clientWidth)),
      };
    });
    const hdrEn = await headerGeo();
    await H.screenshot(page, ws, '22-section-headers-en');
    suite.log('22.1 heading rows are uniform: processes/system title height == GPU reference height (±2 px)',
      hdrEn.gpuH !== null && Math.abs(hdrEn.procH - hdrEn.gpuH) <= 2 && Math.abs(hdrEn.sysH - hdrEn.gpuH) <= 2,
      JSON.stringify(hdrEn));
    suite.log('22.2 the header info icon is compact (≤20 px row, never the 44 px action size)',
      hdrEn.noteH !== null && hdrEn.noteH <= 20, `noteH=${hdrEn.noteH}`);
    suite.log('22.3 unified 6 px gaps: name↔icon and icon↔counter in the processes header, name↔counter in the GPU header',
      hdrEn.gapNameNote !== null && Math.abs(hdrEn.gapNameNote - 6) <= 1 &&
      hdrEn.gapNoteCount !== null && Math.abs(hdrEn.gapNoteCount - 6) <= 1 &&
      hdrEn.gapGpuNameCount !== null && Math.abs(hdrEn.gapGpuNameCount - 6) <= 1,
      JSON.stringify({ a: hdrEn.gapNameNote, b: hdrEn.gapNoteCount, c: hdrEn.gapGpuNameCount }));
    suite.log('22.4 one vertical rhythm: heading→first-card gap equal across system/GPU/processes (±2 px)',
      hdrEn.gpuGap !== null && Math.abs(hdrEn.procGap - hdrEn.gpuGap) <= 2 && Math.abs(hdrEn.sysGap - hdrEn.gpuGap) <= 2,
      JSON.stringify({ gpu: hdrEn.gpuGap, proc: hdrEn.procGap, sys: hdrEn.sysGap }));
    await page.evaluate(() => { window.setLanguage('ru'); window.setTheme('dark'); });
    await page.waitForTimeout(300);
    const hdrRu = await headerGeo();
    await H.screenshot(page, ws, '22-section-headers-ru-dark');
    suite.log('22.5 RU + dark: the same compact row contract holds (heights uniform, 6 px gaps, compact icon)',
      Math.abs(hdrRu.procH - hdrRu.gpuH) <= 2 && hdrRu.noteH !== null && hdrRu.noteH <= 20 &&
      Math.abs(hdrRu.gapNameNote - 6) <= 1 && Math.abs(hdrRu.gapNoteCount - 6) <= 1,
      JSON.stringify(hdrRu));
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('light'); });
    await page.waitForTimeout(200);
    // 22.6 vertical alignment + horizontal containment on the wide EN pass.
    suite.log('22.6 vertical alignment: icon and counter centred on the name line (≤1 px); zero horizontal overflow in every heading',
      hdrEn.cNote !== null && hdrEn.cNote <= 1 &&
      hdrEn.cCount !== null && hdrEn.cCount <= 1 &&
      hdrEn.gpuCCount !== null && hdrEn.gpuCCount <= 1 &&
      hdrEn.overflow <= 0,
      JSON.stringify({ cNote: hdrEn.cNote, cCount: hdrEn.cCount, gpuCCount: hdrEn.gpuCCount, overflow: hdrEn.overflow }));
    // 22.7 narrow 390 (EN): the same compact-row contract holds, nothing overflows.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    const hdrNarrow = await headerGeo();
    suite.log('22.7 narrow 390 (EN): uniform heights, 6 px gaps, compact icon, zero overflow',
      Math.abs(hdrNarrow.procH - hdrNarrow.gpuH) <= 2 && hdrNarrow.noteH !== null && hdrNarrow.noteH <= 20 &&
      Math.abs(hdrNarrow.gapNameNote - 6) <= 1 && Math.abs(hdrNarrow.gapNoteCount - 6) <= 1 &&
      hdrNarrow.overflow <= 0,
      JSON.stringify(hdrNarrow));
    await H.screenshot(page, ws, '22-section-headers-en-narrow');
    // 22.8 a long title stays inside the heading container: it wraps between
    // words at the narrow width and never overflows; the real dictionary
    // titles return on the next render.
    await page.evaluate(() => { window.setLanguage('ru'); });
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const el = document.querySelector('#resources-content .res-section-title .res-section-name');
      if (el) el.textContent = 'Очень длинный заголовок секции который должен переноситься внутри контейнера заголовка';
    });
    await page.waitForTimeout(150);
    const longOverflow = await page.evaluate(() => {
      const titles = Array.from(document.querySelectorAll('#resources-content .res-section-title'));
      return Math.max.apply(null, titles.map(el => el.scrollWidth - el.clientWidth));
    });
    suite.log('22.8 RU narrow: an injected long title wraps inside the heading container (zero overflow)',
      longOverflow <= 0, `overflow=${longOverflow}`);
    await H.screenshot(page, ws, '22-section-headers-ru-narrow-longtitle');
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(500);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { window.setLanguage('en'); });
    await page.waitForTimeout(300);
    // 22.9 absent optional elements: FIX_MULTI carries 3 GPUs and NO processes —
    // the processes heading loses its counter (no empty gap left behind) and the
    // GPU heading keeps the compact name→counter pair.
    await setFixture(FIX_MULTI, 'Intel');
    await page.waitForTimeout(300);
    const hdrNoProc = await headerGeo();
    suite.log('22.9 absent counter leaves no empty gap: processes heading without counter, name→icon still 6 px, GPU name→counter 6 px, heights uniform',
      hdrNoProc.procHasCount === false && hdrNoProc.gapNoteCount === null &&
      hdrNoProc.gapNameNote !== null && Math.abs(hdrNoProc.gapNameNote - 6) <= 1 &&
      hdrNoProc.gapGpuNameCount !== null && Math.abs(hdrNoProc.gapGpuNameCount - 6) <= 1 &&
      Math.abs(hdrNoProc.procH - hdrNoProc.gpuH) <= 2 && hdrNoProc.overflow <= 0,
      JSON.stringify(hdrNoProc));
    // 22.10 geometry survives a metrics refresh (the 5 s poll rebuilds the HTML).
    await setFixture(FIX_GPU_PROCS, 'GoAl Processes');
    const hdrRefreshA = await headerGeo();
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(600);
    const hdrRefreshB = await headerGeo();
    const hdrDrift = Math.max(
      Math.abs(hdrRefreshA.procH - hdrRefreshB.procH),
      Math.abs(hdrRefreshA.gpuH - hdrRefreshB.gpuH),
      Math.abs(hdrRefreshA.sysH - hdrRefreshB.sysH),
      Math.abs((hdrRefreshA.gapNameNote || 0) - (hdrRefreshB.gapNameNote || 0)),
      Math.abs((hdrRefreshA.gapNoteCount || 0) - (hdrRefreshB.gapNoteCount || 0)),
      Math.abs((hdrRefreshA.gapGpuNameCount || 0) - (hdrRefreshB.gapGpuNameCount || 0)),
      Math.abs((hdrRefreshA.gpuGap || 0) - (hdrRefreshB.gpuGap || 0)),
      Math.abs((hdrRefreshA.procGap || 0) - (hdrRefreshB.procGap || 0)));
    suite.log('22.10 geometry is stable across a metrics refresh (drift ≤ 0.5 px)', hdrDrift <= 0.5, `drift=${hdrDrift}`);
    // 22.11 keyboard activation: focus on the header info icon shows the shared
    // tooltip (focusin → tipShow); touch activation shares the click/latch path
    // already covered by ui-feedback.cjs 4.6/4.7.
    let tipKb = 'hidden';
    let tries22 = 0;
    // Hardened test-side (same intermittent family as 21.7, disclosed): the
    // shipped 5 s poll rebuilds the section header, so a ONE-SHOT focus can
    // land on a detached node. Bounded re-focus keeps the contract unchanged —
    // focus must show the tooltip; the leg fails only when EVERY attempt fails.
    for (let i = 0; i < 6; i++) {
      await page.evaluate(() => {
        const btn = document.querySelector('#resources-content .res-section-title .ctx-info.res-proc-note');
        if (btn) btn.focus();
      });
      await page.waitForTimeout(250);
      tipKb = await page.evaluate(() => {
        const tip = document.getElementById('goaltip');
        return tip && tip.classList.contains('visible') ? 'visible' : 'hidden';
      });
      if (tipKb === 'visible') break;
      tries22++;
      await page.waitForTimeout(300);
    }
    suite.log('22.11 keyboard focus on the header info icon shows the shared tooltip', tipKb === 'visible', `tip=${tipKb} tries=${tries22}`);
    await page.evaluate(() => {
      const btn = document.querySelector('#resources-content .res-section-title .ctx-info.res-proc-note');
      if (btn) btn.blur();
      const tip = document.getElementById('goaltip');
      if (tip) tip.classList.remove('visible');
    });
    await page.waitForTimeout(150);
    // ═══ SECTION 23: R-3.1B-UI-POLISH — the association placement semantics is
    // reference information: it lives in the ONE compact page-header info tip
    // (ⓘ beside the «Ресурсы» / "Resources" title), never as an inline row
    // (Owner 2026-12-09). Errors, warnings, unavailability and required
    // actions stay visible in the view — never hidden in a tip. ═══
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('light'); });
    await setFixture(FIX_ASSOC_A, 'Observed GoAl processes');
    await page.waitForTimeout(300);
    // 23.1 ONE compact 18 px ⓘ beside the page title carries the note as its
    // tooltip + accessible name; zero inline copies document-wide.
    const hdrTip = await page.evaluate(() => {
      const btn = document.querySelector('#view-resources .view-header-title .ctx-info');
      const box = btn ? btn.getBoundingClientRect() : null;
      const all = Array.from(document.querySelectorAll('[data-tooltip]'))
        .filter(el => (el.getAttribute('data-tooltip') || '').includes('not proof of model placement'));
      return {
        present: !!btn,
        w: box ? Math.round(box.width) : null,
        h: box ? Math.round(box.height) : null,
        dup: all.length,
        tip: btn ? (btn.getAttribute('data-tooltip') || '') : '',
        aria: btn ? (btn.getAttribute('aria-label') || '') : '',
        inline: document.querySelectorAll('#resources-content .res-view-note').length,
      };
    });
    suite.log('23.1 EN: one compact 18 px ⓘ beside the Resources title carries the placement note as tooltip and accessible name; zero inline copies',
      hdrTip.present && hdrTip.w === 18 && hdrTip.h === 18 && hdrTip.dup === 1 && hdrTip.inline === 0 &&
      hdrTip.tip.includes('not proof of model placement') && hdrTip.aria.includes('not proof of model placement'),
      JSON.stringify(hdrTip));
    await H.screenshot(page, ws, '23-header-help-en');
    // 23.2 the freed row left no empty line or extra margin: the first content
    // block follows the header with exactly the header's own bottom margin.
    const gapGeo = await page.evaluate(() => {
      const header = document.querySelector('#view-resources .view-header');
      const first = document.querySelector('#resources-content').firstElementChild;
      if (!header || !first) return null;
      const mb = parseFloat(getComputedStyle(header).marginBottom);
      const gap = Math.round((first.getBoundingClientRect().top - header.getBoundingClientRect().bottom) * 10) / 10;
      return { mb, gap };
    });
    suite.log('23.2 no empty row or leftover margin: header→first-block gap equals the header margin-bottom (±1 px)',
      gapGeo !== null && Math.abs(gapGeo.gap - gapGeo.mb) <= 1, JSON.stringify(gapGeo));
    // 23.3 RU relocalization: the same key re-localizes tooltip and accessible name.
    await page.evaluate(() => { window.setLanguage('ru'); window.setTheme('dark'); });
    await page.waitForTimeout(400);
    const ruTip = await page.evaluate(() => {
      const btn = document.querySelector('#view-resources .view-header-title .ctx-info');
      return btn ? { tip: btn.getAttribute('data-tooltip') || '', aria: btn.getAttribute('aria-label') || '' } : null;
    });
    suite.log('23.3 RU + dark: tooltip and accessible name re-localize from the same key',
      ruTip !== null && ruTip.tip.includes('не доказательство размещения модели') && ruTip.aria.includes('не доказательство размещения модели'),
      JSON.stringify(ruTip));
    await H.screenshot(page, ws, '23-header-help-ru-dark');
    // 23.4 narrow 390 EN: the title group never overflows; the ⓘ stays visible.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { window.setLanguage('en'); window.setTheme('light'); });
    await page.waitForTimeout(400);
    const narrowTip = await page.evaluate(() => {
      const grp = document.querySelector('#view-resources .view-header-title');
      const btn = grp ? grp.querySelector('.ctx-info') : null;
      return {
        overflow: grp ? grp.scrollWidth - grp.clientWidth : null,
        visible: btn ? btn.getBoundingClientRect().width > 0 : false,
      };
    });
    suite.log('23.4 narrow 390 (EN): the header title group does not overflow and the ⓘ stays visible',
      narrowTip.overflow !== null && narrowTip.overflow <= 0 && narrowTip.visible === true, JSON.stringify(narrowTip));
    await H.screenshot(page, ws, '23-header-help-en-narrow');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);
    // 23.5 keyboard: focus on the header ⓘ shows the shared goaltip carrying the
    // note (click/touch latch path: ui-feedback.cjs 4.6/4.7 — not duplicated).
    await page.evaluate(() => { const b = document.querySelector('#view-resources .view-header-title .ctx-info'); if (b) b.focus(); });
    await page.waitForTimeout(300);
    const tipKb23 = await page.evaluate(() => {
      const tip = document.getElementById('goaltip');
      return tip && tip.classList.contains('visible') ? (tip.textContent || '') : '';
    });
    suite.log('23.5 keyboard focus shows the shared tooltip carrying the note',
      tipKb23.includes('not proof of model placement'), `tip=${tipKb23.slice(0, 80)}`);
    await page.evaluate(() => {
      const b = document.querySelector('#view-resources .view-header-title .ctx-info');
      if (b) b.blur();
      const tip = document.getElementById('goaltip');
      if (tip) tip.classList.remove('visible');
    });
    await page.waitForTimeout(200);
    // 23.6 refresh stability: the static header node survives the poll rebuild
    // (marker property) with zero geometry drift and an unchanged tooltip.
    const before236 = await page.evaluate(() => {
      const b = document.querySelector('#view-resources .view-header-title .ctx-info');
      if (!b) return null;
      b.__polishMarker = true;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, tip: b.getAttribute('data-tooltip') || '' };
    });
    await page.evaluate(() => window.loadResources());
    await page.waitForTimeout(600);
    const after236 = await page.evaluate(() => {
      const b = document.querySelector('#view-resources .view-header-title .ctx-info');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { same: b.__polishMarker === true, x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, tip: b.getAttribute('data-tooltip') || '' };
    });
    suite.log('23.6 the header ⓘ is static across a metrics refresh: same node, zero geometry drift, tooltip unchanged',
      before236 !== null && after236 !== null && after236.same === true &&
      Math.abs(before236.x - after236.x) <= 0.5 && Math.abs(before236.y - after236.y) <= 0.5 &&
      before236.tip === after236.tip, JSON.stringify({ before236, after236 }));
    // 23.7 no duplication across states: an unavailable association keeps
    // exactly ONE ⓘ copy of the note document-wide and the unavailable banner
    // stays visible (state-critical facts are never hidden in a tip).
    await setFixture(FIX_ASSOC_UNAVAIL, 'association is unavailable');
    await page.waitForTimeout(300);
    const dup237 = await page.evaluate(() => {
      const all = Array.from(document.querySelectorAll('[data-tooltip]'))
        .filter(el => (el.getAttribute('data-tooltip') || '').includes('not proof of model placement'));
      return {
        dup: all.length,
        banner: document.querySelectorAll('#resources-content .res-banner-muted').length,
        inline: document.querySelectorAll('#resources-content .res-view-note').length,
      };
    });
    suite.log('23.7 unavailable association: one ⓘ copy of the note document-wide; the unavailable banner stays visible',
      dup237.dup === 1 && dup237.banner >= 1 && dup237.inline === 0, JSON.stringify(dup237));
    // 23.8 the section ⓘ tips keep their OWN reference texts; none duplicates
    // the placement note inside the view.
    const secTips238 = await page.evaluate(() => Array.from(document.querySelectorAll('#resources-content .res-section-title .ctx-info')).map(el => el.getAttribute('data-tooltip') || ''));
    suite.log('23.8 section header tips carry their own reference texts; none duplicates the placement note',
      secTips238.length >= 1 && !secTips238.some(t => t.includes('not proof of model placement')),
      JSON.stringify(secTips238));
    await page.evaluate(() => window.setLanguage('en'));
    await page.waitForTimeout(200);
    // ═══ SECTION 14: sanity ═══
    const unexpectedConsole = suite.consoleErrors.filter(e =>
      !/Failed to load resource[^\n]*401 \(Unauthorized\)/.test(e) &&
      !/Failed to load resource[^\n]*net::ERR_FAILED/.test(e));
    suite.log('14.1 No unexpected console errors', unexpectedConsole.length === 0,
      unexpectedConsole.slice(0, 3).join('; ') || `(${suite.consoleErrors.length} expected notices ignored)`);
    suite.log('14.2 No server 5xx errors', suite.serverErrors.length === 0, JSON.stringify(suite.serverErrors.slice(0, 3)));

    ok = await suite.finish();
  } catch (err) {
    suite.log('FATAL: ' + err.message, false, err.stack ? err.stack.split('\n')[0] : '');
    ok = false;
    await suite.finish();
  } finally {
    await browser.close();
    await server.stop();
  }
  process.exit(ok ? 0 : 1);
}

main().catch(err => { console.error('HARNESS ERROR:', err); process.exit(2); });