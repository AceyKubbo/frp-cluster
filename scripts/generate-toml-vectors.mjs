#!/usr/bin/env bun
/**
 * Generates `crates/frp-core/tests/fixtures/toml_vectors.json` from the real
 * TypeScript implementation in `server/toml.ts` and `server/frp/definitions.ts`.
 *
 * Run: `bun scripts/generate-toml-vectors.mjs`
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseToml,
  stringifyToml,
  deepMergeToml,
  deepMergeClientToml,
  validateToml,
  toPlainValue,
} from '../server/toml.ts';
import {
  proxyToTomlItem,
  visitorToTomlItem,
  validateClientTomlSemantics,
} from '../server/frp/definitions.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(__dirname, '../crates/frp-core/tests/fixtures/toml_vectors.json');

/**
 * Canonical JSON-comparable tree matching the Rust test helper `toml_to_comparable`.
 * Datetimes become tagged objects so Rust's native `toml::Value::Datetime` can be
 * compared semantically without lossy JSON-string round-trips.
 */
function toComparable(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date || (typeof v === 'object' && typeof v.toISOString === 'function')) {
    if (v.isDate === true) return { $date: v.toISOString() };
    if (v.isFloating === true) return { $localDatetime: v.toISOString().slice(0, 19) };
    return { $datetimeMs: v.getTime() };
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return { $float: String(v) };
    return Object.is(v, -0) ? 0 : v;
  }
  if (Array.isArray(v)) return v.map(toComparable).filter((x) => x !== undefined);
  if (typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined || val === null) continue;
      const c = toComparable(val);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return v;
}

const flattenHooks = {
  normalizeProxyPatch: (item) => proxyToTomlItem(item, false),
  normalizeProxyNew: (item) => proxyToTomlItem(item, true),
  normalizeVisitorPatch: (item) => visitorToTomlItem(item, false),
  normalizeVisitorNew: (item) => visitorToTomlItem(item, true),
};

// ------------------------- parse vectors -------------------------
const parseInputs = [
  ['empty document', ''],
  ['comments only', '# hello\n# world\n'],
  [
    'frpc with proxies and visitors',
    [
      'serverAddr = "frps.example.com"',
      'serverPort = 7000',
      'user = "alice"',
      '',
      '[transport]',
      'poolCount = 3',
      'tcpMux = true',
      'heartbeatInterval = 30',
      '',
      '[[proxies]]',
      'name = "ssh"',
      'type = "tcp"',
      'localIP = "127.0.0.1"',
      'localPort = 22',
      'remotePort = 6000',
      '',
      '[[proxies]]',
      'name = "web"',
      'type = "http"',
      'customDomains = ["www.example.com", "blog.example.com"]',
      '',
      '[[visitors]]',
      'name = "v1"',
      'type = "stcp"',
      'serverName = "ssh"',
      'bindPort = 2222',
      'secretKey = "sk"',
    ].join('\n'),
  ],
  [
    'offset datetimes',
    'd1 = 1979-05-27T07:32:00Z\nd2 = 1979-05-27T07:32:00-08:00\nd3 = 2024-12-31T23:59:59.123+08:00\n',
  ],
  ['local date and local datetime', 'd4 = 1979-05-27\nd6 = 1979-05-27T07:32:00\n'],
  [
    'scalars and numeric formats',
    [
      'hex = 0xDEADBEEF',
      'oct = 0o755',
      'bin = 0b11010110',
      'underscore = 1_000_000',
      'neg = -42',
      'flt = 3.14',
      'exp = 5e3',
      'infv = inf',
      'neginf = -inf',
      'boolT = true',
      'boolF = false',
    ].join('\n'),
  ],
  [
    'quoted keys literal strings multiline strings',
    [
      '"my key" = "quoted"',
      "'literal\\path' = 'C:\\Users\\test'",
      'multi = """',
      'line1',
      'line2"""',
      'escapes = "tab\\tquote\\"slash\\\\"',
    ].join('\n'),
  ],
  [
    'nested tables and arrays and inline tables',
    [
      'arr = [1, 2, 3]',
      'emptyArr = []',
      'nestedArr = [[1, 2], [3, 4]]',
      'inline = { a = 1, b = "two", c = { d = true } }',
      'objs = [{ x = 1 }, { x = 2 }]',
      '',
      '[a]',
      '[a.b.c]',
      'value = "deep"',
    ].join('\n'),
  ],
];

const parseCases = parseInputs.map(([name, input]) => {
  const parsed = parseToml(input);
  return { name, input, ok: true, expected: toComparable(parsed) };
});

// ------------------------- validate vectors -------------------------
const validateInputs = [
  ['valid simple', 'serverPort = 7000\n', true],
  ['invalid unclosed array', 'invalid = [unclosed', false],
  ['duplicate key', 'a = 1\na = 2\n', false],
  ['bad header', '[proxies\nname = "x"\n', false],
  ['bare invalid token', 'foo = bar\n', false],
  ['unclosed string', 'foo = "bar\n', false],
  ['trailing garbage', 'a = 1\n===\n', false],
];
const validateCases = validateInputs.map(([name, input, ok]) => {
  const res = { name, input, ok };
  if (ok) {
    res.expected = toComparable(validateToml(input));
  } else {
    let msg = '';
    try {
      validateToml(input);
    } catch (e) {
      msg = e.message;
    }
    res.errorPrefix = 'TOML 解析失败：';
    res.tsMessage = msg;
    try {
      parseToml(input);
      res.parseOk = true;
    } catch (e) {
      res.parseOk = false;
      res.parseMessageNonEmpty = Boolean(e && e.message);
    }
  }
  return res;
});

// ------------------------- stringify vectors -------------------------
const stringifySpecs = [
  {
    name: 'basic config with array of tables and null cleaning',
    value: {
      serverAddr: '127.0.0.1',
      serverPort: 7000,
      emptyTable: {},
      nil: null,
      nested: { keep: true, drop: null, port: 8080 },
      proxies: [
        { name: 'a', type: 'tcp', localPort: 22, nilInProxy: null },
        { name: 'b', type: 'http', customDomains: ['a.com', 'b.com'], subTable: { x: 1, y: 'two' } },
      ],
      visitors: [{ name: 'v', type: 'stcp', serverName: 'a', bindPort: 2222 }],
    },
  },
  {
    name: 'special characters unicode escapes and floats',
    value: {
      'weird key': 'value with "quotes" and \\ backslash',
      'single quote key': "it's literal-ish",
      newlineStr: 'line1\nline2\nline3',
      unicode: '中文测试 🚀',
      floatInt: 10.0,
      floatFrac: 0.125,
      negative: -12345,
      longArray: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      mixedArray: [],
      arrOfStrings: ['x', 'y', 'z'],
      bools: [true, false, true],
      nestedOnlyTables: { level1: { level2: { leaf: 'ok' } } },
    },
  },
  {
    name: 'nested arrays of tables',
    value: {
      group: [
        { name: 'g1', items: [{ name: 'i1', port: 1 }, { name: 'i2', port: 2 }] },
        { name: 'g2', items: [{ name: 'i3', port: 3 }] },
      ],
    },
  },
];
const stringifyTomlInputSpecs = [
  {
    name: 'datetime roundtrip from TOML input',
    tomlInput: 'd1 = 2024-01-02T03:04:05Z\nd2 = 1979-05-27T07:32:00-08:00\n[inner]\nd3 = 2020-06-07T08:09:10+02:00\n',
  },
  {
    name: 'local date and local datetime stringify roundtrip',
    tomlInput: 'd4 = 1979-05-27\n[inner]\nd6 = 1979-05-27T07:32:00\n',
  },
];

const stringifyCases = [];
for (const spec of stringifySpecs) {
  const text = stringifyToml(spec.value);
  const reparsed = parseToml(text);
  stringifyCases.push({
    name: spec.name,
    inputKind: 'json',
    value: spec.value,
    tsText: text,
    expectedRoundtrip: toComparable(reparsed),
  });
}
for (const spec of stringifyTomlInputSpecs) {
  const input = parseToml(spec.tomlInput);
  const text = stringifyToml(input);
  const reparsed = parseToml(text);
  stringifyCases.push({
    name: spec.name,
    inputKind: 'toml',
    tomlInput: spec.tomlInput,
    tsText: text,
    expectedRoundtrip: toComparable(reparsed),
  });
}

// ------------------------- deepMergeToml vectors -------------------------
const deepMergeJsonSpecs = [
  {
    name: 'nested merge preserves unmentioned keys',
    base: { serverAddr: 'a', transport: { poolCount: 3, keep: true }, arr: [1, 2] },
    patch: { transport: { poolCount: 8 } },
  },
  {
    name: 'null in patch deletes key from output',
    base: { a: 1, b: 2, t: { x: 1, y: 2 } },
    patch: { a: null, t: { x: null } },
  },
  {
    name: 'array and scalar overrides replace rather than concat',
    base: { arr: [1, 2, 3], scalar: 'old', obj: { a: 1 } },
    patch: { arr: [9, null, 8], scalar: { nested: true }, obj: 'now-string' },
  },
  {
    name: 'non-table patch leaves base',
    base: { a: 1 },
    patch: null,
  },
  {
    name: 'null array elements cleaned on output',
    base: { arr: [1, null, 2], nestedArr: [[null, 1], [null]] },
    patch: { added: [null, 'ok'] },
  },
];
const deepMergeTomlTextSpecs = [
  {
    name: 'datetime values preserved through deep merge',
    baseToml: 'd = 2024-01-02T03:04:05Z\nkeepDt = 1979-05-27\n[auth]\ntoken = "old"\nexp = 2030-01-01T00:00:00Z\n',
    patchToml: '[auth]\ntoken = "new"\n',
  },
];

const deepMergeCases = [];
for (const s of deepMergeJsonSpecs) {
  const merged = deepMergeToml(s.base, s.patch);
  // Verify serialization cleans undefined/null just like stringifyToml.
  const text = stringifyToml(merged);
  const reparsed = parseToml(text);
  deepMergeCases.push({
    name: s.name,
    inputKind: 'json',
    base: s.base,
    patch: s.patch,
    expectedPlain: toComparable(toPlainValue(merged) || {}),
    expectedRoundtrip: toComparable(reparsed),
  });
}
for (const s of deepMergeTomlTextSpecs) {
  const base = parseToml(s.baseToml);
  const patch = parseToml(s.patchToml);
  const merged = deepMergeToml(base, patch);
  const text = stringifyToml(merged);
  deepMergeCases.push({
    name: s.name,
    inputKind: 'toml',
    baseToml: s.baseToml,
    patchToml: s.patchToml,
    expectedPlain: toComparable(toPlainValue(merged)),
    expectedRoundtrip: toComparable(parseToml(text)),
  });
}

// ------------------------- deepMergeClientToml vectors -------------------------
const clientBaseToml = [
  'serverAddr = "frps.example.com"',
  'serverPort = 7000',
  '',
  '[[proxies]]',
  'name = "keep-me"',
  'type = "tcp"',
  'localPort = 22',
  'remotePort = 20022',
  '',
  '[[proxies]]',
  'name = "update-me"',
  'type = "stcp"',
  'localIP = "192.168.1.5"',
  'localPort = 3389',
  'secretKey = "old-sk"',
  '',
  '[[visitors]]',
  'name = "old-v"',
  'type = "stcp"',
  'serverName = "remote-a"',
  'bindPort = 13000',
  'secretKey = "v-sk"',
  '',
].join('\n');

const clientPatchToml = [
  '[[proxies]]',
  'name = "update-me"',
  'type = "stcp"',
  'secretKey = "new-sk"',
  '',
  '[[visitors]]',
  'name = "old-v"',
  '__delete = true',
  '',
  '[[visitors]]',
  'name = "new-v"',
  'type = "xtcp"',
  'serverName = "xtcp-b"',
  'secretKey = "x-sk"',
  'bindPort = 13390',
].join('\n');

const clientMergeSpecs = [
  {
    name: 'protocols.test.ts merge with flatten hooks',
    inputKind: 'toml',
    baseToml: clientBaseToml,
    patchToml: clientPatchToml,
    mergeListByName: null, // default
    hooks: 'flatten',
  },
  {
    name: 'merge by name without hooks keeps raw extra fields and _remove',
    inputKind: 'toml',
    baseToml:
      'keep = 1\n[[proxies]]\nname = " a "\ntype = "tcp"\nlocalPort = 22\nextra = 1\n[[proxies]]\nname = "b"\ntype = "udp"\nlocalPort = 53\n[[visitors]]\nname = "v"\ntype = "stcp"\nserverName = "s"\nbindPort = 1\n',
    patchToml:
      '[[proxies]]\nname = "b"\n_remove = true\n[[proxies]]\nname = "a"\nlocalPort = 23\n[[proxies]]\nname = "   "\nlocalPort = 99\n[[proxies]]\nname = "new"\ntype = "tcp"\nlocalPort = 80\n',
    mergeListByName: null,
    hooks: 'none',
  },
  {
    name: 'mergeListByName false replaces arrays wholesale',
    inputKind: 'json',
    baseJson: parseToml(clientBaseToml),
    patchJson: { proxies: [] },
    mergeListByName: false,
    hooks: 'none',
  },
  {
    name: 'nested Store sub-blocks flattened with hooks (protocols.test.ts)',
    inputKind: 'json',
    baseJson: {
      proxies: [{ name: 'nested-ok', type: 'tcp', localPort: 22, localIP: '127.0.0.1' }],
      transport: { poolCount: 5 },
    },
    patchJson: {
      proxies: [
        { name: 'nested-ok', type: 'stcp', stcp: { localPort: 443, secretKey: 'n-sk' } },
        { name: 'brand-new', type: 'tcpmux', tcpmux: { localPort: 8080, subdomain: 'svc' } },
      ],
    },
    mergeListByName: null,
    hooks: 'flatten',
  },
  {
    name: 'update nested config table recursively and preserve base only keys',
    inputKind: 'json',
    baseJson: { serverAddr: '1.2.3.4', transport: { poolCount: 3, keep: true }, auth: { token: 't' } },
    patchJson: { transport: { poolCount: 9 }, newKey: 'yes' },
    mergeListByName: true,
    hooks: 'none',
  },
  {
    name: 'patch proxies non-array falls back to base proxies',
    inputKind: 'json',
    baseJson: { proxies: [{ name: 'x', type: 'tcp', localPort: 1 }] },
    patchJson: { proxies: 'bad' },
    mergeListByName: true,
    hooks: 'none',
  },
  {
    name: 'JSON patch explicit null removes top-level and transport fields',
    inputKind: 'json',
    baseJson: { serverAddr: '1.2.3.4', serverPort: 7000, transport: { poolCount: 3, keep: true } },
    patchJson: { serverPort: null, transport: { poolCount: null, heartbeatTimeout: 60 } },
    mergeListByName: true,
    hooks: 'none',
  },
  {
    name: 'JSON patch null inside nested proxy with flatten hooks',
    inputKind: 'json',
    baseJson: {
      proxies: [{ name: 'p1', type: 'tcp', localIP: '127.0.0.1', localPort: 22, remotePort: 2000 }],
    },
    patchJson: {
      proxies: [{ name: 'p1', remotePort: null, localPort: 2222 }],
    },
    mergeListByName: true,
    hooks: 'flatten',
  },
];

const deepMergeClientCases = clientMergeSpecs.map((s) => {
  const base = s.inputKind === 'toml' ? parseToml(s.baseToml) : s.baseJson;
  const patch = s.inputKind === 'toml' ? parseToml(s.patchToml) : s.patchJson;
  const opts = {};
  if (s.mergeListByName !== null && s.mergeListByName !== undefined) {
    opts.mergeListByName = s.mergeListByName;
  }
  if (s.hooks === 'flatten') Object.assign(opts, flattenHooks);
  const merged = deepMergeClientToml(base, patch, opts);
  const text = stringifyToml(merged);
  const reparsed = parseToml(text);
  return {
    name: s.name,
    inputKind: s.inputKind,
    baseToml: s.baseToml ?? null,
    patchToml: s.patchToml ?? null,
    baseJson: s.baseJson ?? null,
    patchJson: s.patchJson ?? null,
    mergeListByName: s.mergeListByName,
    hooks: s.hooks,
    tsText: text,
    expected: toComparable(reparsed),
    semanticValidAfterRoundtrip: (() => {
      try {
        validateClientTomlSemantics(reparsed);
        return true;
      } catch {
        return false;
      }
    })(),
  };
});

const out = {
  generatedBy: 'scripts/generate-toml-vectors.mjs',
  note: 'Generated by running real server/toml.ts and server/frp/definitions.ts via Bun.',
  parseCases,
  validateCases,
  stringifyCases,
  deepMergeCases,
  deepMergeClientCases,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log(
  `Wrote ${outPath}: parse=${parseCases.length}, validate=${validateCases.length}, stringify=${stringifyCases.length}, deepMerge=${deepMergeCases.length}, clientMerge=${deepMergeClientCases.length}`,
);
