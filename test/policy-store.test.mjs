import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultPolicyRecord,
  normalizeChatKey,
  normalizeUserId,
  resolvePolicy,
  validatePolicyPatch,
  validatePolicyRecord,
} from '../src/policy.mjs';
import { createPolicyService } from '../src/service.mjs';
import {
  createPolicyStore,
  ECPAN_POLICY_DOMAIN,
  ECPAN_POLICY_DOMAIN_NAME,
  ecpanPolicyKey,
} from '../src/store.mjs';
import { ECPAN_ADMISSION_CONTRACT_VERSION } from '../src/service.mjs';

/**
 * 官方 storageDomain 的最小子集（与连接器 memo 测试同一套形状）：
 * 介质状态放在 fake 自己身上，因此可以真的验证"重开还在"。
 */
function createFakeStorageDomain() {
  const media = new Map();
  const fake = {
    media,
    failOpen: new Set(),
    failPut: false,
    failDelete: false,
    async open(spec) {
      if (fake.failOpen.has(spec.name)) throw new Error(`domain ${spec.name} is unavailable`);
      if (!media.has(spec.name)) media.set(spec.name, { tables: new Map(), global: undefined });
      const state = media.get(spec.name);
      const tables = new Map();
      const domain = {
        spec,
        closed: false,
        table(name) {
          if (!spec.tables[name]) throw new Error(`unknown table ${name}`);
          if (!tables.has(name)) {
            if (!state.tables.has(name)) state.tables.set(name, new Map());
            tables.set(name, createTable(state.tables.get(name), spec.tables[name].valueSchema, fake));
          }
          return tables.get(name);
        },
        async close() { domain.closed = true; },
      };
      domain.global = {
        get: () => structuredClone(state.global ?? spec.global.initial),
        async set(value) { state.global = structuredClone(spec.global.schema.parse(value)); },
      };
      return domain;
    },
  };
  return fake;
}

function createTable(records, schema, hooks = {}) {
  return {
    get: (key) => records.get(key),
    entries: () => records.entries(),
    async put(key, value) {
      if (hooks.failPut === true) throw new Error('simulated put failure');
      if (!/^[a-zA-Z0-9_-]+$/u.test(key)) throw new Error(`invalid record key ${key}`);
      records.set(key, structuredClone(schema.parse(value)));
    },
    async delete(key) {
      if (hooks.failDelete === true) throw new Error('simulated delete failure');
      return records.delete(key);
    },
  };
}

const DIRECT_PATCH = Object.freeze({
  mode: 'allowlist',
  users: [{ id: 'u123', canExecuteCommands: true }],
  freeResponse: false,
  steerRequiresCommand: false,
  privateOnlyCommands: false,
});

test('默认记录是白名单 + 空名单，求值结果为 fail-closed', () => {
  const record = createDefaultPolicyRecord();
  assert.deepEqual(record, {
    mode: 'allowlist',
    users: [],
    freeResponse: false,
    steerRequiresCommand: false,
    privateOnlyCommands: false,
  });
  const state = resolvePolicy(record, { senderId: 'u1' });
  assert.equal(state.configured, true);
  assert.equal(state.admitted, false);
  assert.equal(state.canExecuteCommands, false);
  assert.equal(state.freeResponse, false);
  const missing = resolvePolicy(null, { senderId: 'u1' });
  assert.equal(missing.configured, false);
  assert.equal(missing.admitted, false);
  assert.equal(missing.canExecuteCommands, false);
});

test('未命中任何配置时命令权限一律为假，即 DENY_SCOPE 语义', async () => {
  const store = createPolicyStore();
  const state = await store.resolve('ecpan:app|u123', 'u123');
  assert.equal(state.configured, false);
  assert.equal(state.admitted, false);
  assert.equal(state.canExecuteCommands, false);
  assert.equal(state.freeResponse, false);
});

test('set/get/list/remove 往返一致，并按 chatKey 排序', async () => {
  const service = createPolicyService({ store: createPolicyStore() });
  await service.set('ecpan:app|u2', { ...DIRECT_PATCH, users: [{ id: 'u2', canExecuteCommands: false }] });
  await service.set('ecpan:app|g1', { ...DIRECT_PATCH, mode: 'open', users: [] });
  assert.deepEqual(service.list().map((record) => record.chatKey), ['ecpan:app|g1', 'ecpan:app|u2']);
  assert.deepEqual(service.get('ecpan:app|u2'), {
    chatKey: 'ecpan:app|u2',
    ...DIRECT_PATCH,
    users: [{ id: 'u2', canExecuteCommands: false }],
  });
  assert.equal(service.get('ecpan:app|u404'), null);
  assert.deepEqual(await service.remove('ecpan:app|u2'), { chatKey: 'ecpan:app|u2', removed: true });
  assert.deepEqual(await service.remove('ecpan:app|u2'), { chatKey: 'ecpan:app|u2', removed: false });
  assert.equal(service.list().length, 1);
});

test('补丁只改给出的字段，其余字段保持原值', async () => {
  const store = createPolicyStore();
  await store.set('ecpan:app|u123', DIRECT_PATCH);
  const updated = await store.set('ecpan:app|u123', { steerRequiresCommand: true });
  assert.equal(updated.steerRequiresCommand, true);
  assert.deepEqual(updated.users, DIRECT_PATCH.users);
  assert.equal(updated.mode, 'allowlist');
});

test('非法输入抛出带 code 的错误：用户 ID、布尔、模式、未知字段、空补丁', () => {
  assert.throws(() => normalizeUserId('u 1'), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => normalizeUserId('u'.repeat(129)), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => normalizeUserId(42), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => normalizeChatKey('no-separator'), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => normalizeChatKey('bot|u1|x|y'), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => validatePolicyPatch({}), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => validatePolicyPatch({ nope: 1 }), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => validatePolicyPatch({ freeResponse: 'yes' }), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => validatePolicyPatch({ mode: 'everyone' }), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(
    () => validatePolicyPatch({ users: [{ id: 'u1', canExecuteCommands: 'yes' }] }),
    (error) => error.code === 'ecpan-policy-invalid',
  );
  assert.throws(
    () => validatePolicyPatch({ users: [{ id: 'u1', canExecuteCommands: true }, { id: 'u1', canExecuteCommands: false }] }),
    (error) => error.code === 'ecpan-policy-invalid',
  );
  assert.throws(
    () => validatePolicyRecord({ ...DIRECT_PATCH, extra: true }),
    (error) => error.code === 'ecpan-policy-invalid',
  );
});

test('storageDomain 缺失时退化为内存后端且不抛错，写入仍然可用', async () => {
  const warnings = [];
  const store = createPolicyStore({ logger: { warn: (...args) => warnings.push(args) } });
  assert.equal(store.backend, 'memory');
  assert.equal(await store.hydrate(null), 'memory');
  await store.set('ecpan:app|u123', DIRECT_PATCH);
  assert.equal(store.status().backend, 'memory');
  assert.equal(store.status().chats, 1);
  assert.equal(warnings.length, 0);
});

test('打开存储域后是 write-through，重开仍能读回（含 global 文档形状）', async () => {
  const storageDomain = createFakeStorageDomain();
  const first = createPolicyStore();
  const opened = await storageDomain.open(ECPAN_POLICY_DOMAIN);
  assert.equal(await first.hydrate(opened), 'storage');
  assert.equal(first.backend, 'storage');
  await first.set('ecpan:app|u123', DIRECT_PATCH);
  const stored = storageDomain.media.get(ECPAN_POLICY_DOMAIN_NAME).tables.get('policy');
  assert.ok(stored.has(ecpanPolicyKey('ecpan:app|u123')), '记录按哈希键落盘');
  assert.deepEqual([...stored.values()][0].chatKey, 'ecpan:app|u123');
  const written = first.get('ecpan:app|u123');
  await first.close();

  const second = createPolicyStore();
  await second.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN));
  assert.deepEqual(second.get('ecpan:app|u123'), written);
  assert.equal(second.status().backend, 'storage');
});

test('单行损坏只让该会话 fail-closed，其它会话照常可用', async () => {
  const storageDomain = createFakeStorageDomain();
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args) };
  const seed = createPolicyStore();
  await seed.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN));
  await seed.set('ecpan:app|u123', DIRECT_PATCH);
  await seed.set('ecpan:app|g456', { ...DIRECT_PATCH, mode: 'open', users: [] });
  await seed.close();

  // 直接破坏介质里的一行：mode 不再合法。
  const table = storageDomain.media.get(ECPAN_POLICY_DOMAIN_NAME).tables.get('policy');
  const brokenKey = ecpanPolicyKey('ecpan:app|u123');
  table.set(brokenKey, { ...table.get(brokenKey), mode: 'everyone' });

  const store = createPolicyStore({ logger });
  assert.equal(await store.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN)), 'storage');
  assert.deepEqual(store.status().damaged, ['ecpan:app|u123']);
  assert.equal(store.get('ecpan:app|u123'), null);
  assert.equal(store.get('ecpan:app|g456').mode, 'open');
  const state = await store.resolve('ecpan:app|u123', 'u123');
  assert.deepEqual(state, { unavailable: true, reason: 'policy-unavailable' });
  assert.equal(warnings.length, 1);

  // 重写该会话后，损坏标记消失。
  await store.set('ecpan:app|u123', DIRECT_PATCH);
  assert.deepEqual(store.status().damaged, []);
});

test('存储域 open 抛错时退回内存后端，不冒泡给调用方', async () => {
  const warnings = [];
  const store = createPolicyStore({ logger: { warn: (...args) => warnings.push(args) } });
  assert.equal(await store.hydrate({ table() { throw new Error('unknown table'); } }), 'memory');
  assert.equal(store.backend, 'memory');
  await store.set('ecpan:app|u123', DIRECT_PATCH);
  assert.equal(store.list().length, 1);
  assert.equal(warnings.length, 1);
});

test('close 之后的写入被拒绝并带 ecpan-policy-closed', async () => {
  const store = createPolicyStore();
  await store.close();
  await assert.rejects(
    () => store.set('ecpan:app|u123', DIRECT_PATCH),
    (error) => error.code === 'ecpan-policy-closed',
  );
  assert.equal(store.status().available, false);
});

test('service 的 status 带 contractVersion，且不因存储缺失而抛错', () => {
  const service = createPolicyService({ store: createPolicyStore() });
  const status = service.status();
  assert.equal(status.contractVersion, 1);
  assert.equal(status.admission, true);
  assert.equal(status.admissionContractVersion, 1);
  assert.equal(status.connectorGate, 'absent');
  assert.equal(status.backend, 'memory');
  assert.equal(status.available, false);
  assert.deepEqual(status.damaged, []);
});

test('resolvePolicy 矩阵：直聊只认名单，群 open 仅对明确的群聊放行，freeResponse 跟随 admitted', () => {
  const directRecord = {
    mode: 'allowlist',
    users: [{ id: '1001', canExecuteCommands: true }],
    freeResponse: true,
    steerRequiresCommand: false,
    privateOnlyCommands: false,
  };
  assert.equal(resolvePolicy(null, { senderId: '1001', direct: true }).admitted, false);
  assert.equal(resolvePolicy(null, { senderId: '1001' }).admitted, false);
  let state = resolvePolicy(directRecord, { senderId: '1001', direct: true });
  assert.equal(state.admitted, true);
  assert.equal(state.allowedSender, true);
  assert.equal(state.freeResponse, true);
  state = resolvePolicy(directRecord, { senderId: '2002', direct: true });
  assert.equal(state.admitted, false);
  assert.equal(state.freeResponse, false);

  const empty = { ...directRecord, users: [] };
  assert.equal(resolvePolicy(empty, { senderId: '1001', direct: true }).admitted, false);
  const directOpenEmpty = { ...empty, mode: 'open' };
  assert.equal(resolvePolicy(directOpenEmpty, { senderId: '1001', direct: true }).admitted, false);
  assert.equal(resolvePolicy(directOpenEmpty, { senderId: '1001' }).admitted, false);
  state = resolvePolicy({ ...directOpenEmpty, users: [{ id: '1001', canExecuteCommands: false }] }, { senderId: '1001', direct: true });
  assert.equal(state.admitted, true);

  const groupRecord = {
    mode: 'allowlist',
    users: [{ id: '1002', canExecuteCommands: false }],
    freeResponse: true,
    steerRequiresCommand: false,
    privateOnlyCommands: false,
  };
  assert.equal(resolvePolicy(groupRecord, { senderId: '1002', direct: false }).admitted, true);
  state = resolvePolicy(groupRecord, { senderId: '1003', direct: false });
  assert.equal(state.admitted, false);
  assert.equal(state.freeResponse, false);
  assert.equal(resolvePolicy({ ...groupRecord, users: [] }, { senderId: '1002', direct: false }).admitted, false);

  const groupOpen = { ...groupRecord, mode: 'open', users: [] };
  state = resolvePolicy(groupOpen, { senderId: 'anyone', direct: false });
  assert.equal(state.admitted, true);
  assert.equal(state.allowedSender, false);
  assert.equal(state.mode, 'open');
  assert.equal(state.freeResponse, true);
  assert.equal(resolvePolicy({ ...groupOpen, freeResponse: false }, { senderId: 'anyone', direct: false }).freeResponse, false);
  assert.equal(resolvePolicy(groupOpen, { senderId: 'anyone' }).admitted, false);
  assert.equal(resolvePolicy(groupOpen, { senderId: 'anyone', direct: true }).admitted, false);
  assert.equal(resolvePolicy(groupOpen, { senderId: 'anyone', direct: 'false' }).admitted, false);

  // canExecuteCommands 不影响准入，只影响命令权限。
  state = resolvePolicy({ ...groupRecord, users: [{ id: '1002', canExecuteCommands: true }] }, { senderId: '1002', direct: false });
  assert.equal(state.admitted, true);
  assert.equal(state.canExecuteCommands, true);
  state = resolvePolicy({ ...groupRecord, users: [{ id: 'other', canExecuteCommands: true }] }, { senderId: '1002', direct: false });
  assert.equal(state.admitted, false);
  assert.equal(state.canExecuteCommands, false);
});

test('store.resolve 透传 direct：仅布尔 true/false 生效，其它视为未知聊天类型', async () => {
  const store = createPolicyStore();
  await store.set('ecpan:app|g456', {
    mode: 'open', users: [], freeResponse: false, steerRequiresCommand: false, privateOnlyCommands: false,
  });
  assert.equal((await store.resolve('ecpan:app|g456', 'anyone', { direct: false })).admitted, true);
  assert.equal((await store.resolve('ecpan:app|g456', 'anyone')).admitted, false);
  assert.equal((await store.resolve('ecpan:app|g456', 'anyone', { direct: true })).admitted, false);
  assert.equal((await store.resolve('ecpan:app|g456', 'anyone', { direct: 'false' })).admitted, false);
  assert.equal((await store.resolve('ecpan:app|g456', 'anyone', null)).admitted, false);
});

test('onChange：成功 set/remove 各回调一次并能读到新快照，revision 单调递增，退订后不再回调', async () => {
  const store = createPolicyStore();
  const service = createPolicyService({ store });
  const seen = [];
  const reasons = [];
  const off = service.onChange((reason) => {
    reasons.push(reason);
    seen.push(service.admissionSnapshot());
  });
  assert.equal(service.admissionSnapshot().revision, 0);
  await service.set('ecpan:app|u123', {
    mode: 'allowlist', users: [{ id: '123', canExecuteCommands: false }], freeResponse: false,
    steerRequiresCommand: false, privateOnlyCommands: false,
  });
  assert.deepEqual(reasons, ['set']);
  assert.equal(seen[0].revision, 1);
  assert.equal(seen[0].records.length, 1);
  assert.equal(seen[0].records[0].chatKey, 'ecpan:app|u123');
  await service.set('ecpan:app|u123', { freeResponse: true });
  assert.deepEqual(reasons, ['set', 'set']);
  assert.equal(seen[1].revision, 2);
  assert.equal(seen[1].records[0].freeResponse, true);
  assert.deepEqual(seen[1].records[0].users, [{ id: '123', canExecuteCommands: false }]);
  await service.remove('ecpan:app|u123');
  assert.deepEqual(reasons, ['set', 'set', 'remove']);
  assert.equal(seen[2].revision, 3);
  assert.deepEqual(seen[2].records, []);
  off();
  off();
  await service.set('ecpan:app|g456', {
    mode: 'allowlist', users: [], freeResponse: false, steerRequiresCommand: false, privateOnlyCommands: false,
  });
  assert.equal(reasons.length, 3);
  assert.equal(service.admissionSnapshot().revision, 4);
  assert.equal(service.admissionSnapshot().records.length, 1);
});

test('remove 不存在的聊天不写盘、不回调、不增 revision', async () => {
  const storageDomain = createFakeStorageDomain();
  const store = createPolicyStore();
  await store.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN));
  const reasons = [];
  store.onChange((reason) => reasons.push(reason));
  assert.deepEqual(await store.remove('ecpan:app|u404'), { chatKey: 'ecpan:app|u404', removed: false });
  assert.equal(store.revision, 0);
  assert.deepEqual(reasons, []);
});

test('落盘失败零变更：put/delete 抛错时 reject ecpan-policy-unavailable，内存/revision/通知都不变', async () => {
  const storageDomain = createFakeStorageDomain();
  const store = createPolicyStore();
  await store.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN));
  const service = createPolicyService({ store });
  const reasons = [];
  service.onChange((reason) => reasons.push(reason));
  const directPatch = {
    mode: 'allowlist', users: [{ id: '123', canExecuteCommands: false }], freeResponse: false,
    steerRequiresCommand: false, privateOnlyCommands: false,
  };
  await service.set('ecpan:app|u123', directPatch);
  assert.equal(store.revision, 1);
  assert.equal(reasons.length, 1);
  const table = storageDomain.media.get(ECPAN_POLICY_DOMAIN_NAME).tables.get('policy');

  storageDomain.failPut = true;
  await assert.rejects(
    () => store.set('ecpan:app|u123', { freeResponse: true }),
    (error) => error.code === 'ecpan-policy-unavailable',
  );
  assert.equal(store.revision, 1);
  assert.equal(store.get('ecpan:app|u123').freeResponse, false);
  assert.equal(reasons.length, 1);
  await assert.rejects(
    () => store.set('ecpan:app|u999', { ...directPatch, users: [{ id: '999', canExecuteCommands: false }] }),
    (error) => error.code === 'ecpan-policy-unavailable',
  );
  assert.equal(store.get('ecpan:app|u999'), null, '失败的新增不得写进内存');
  assert.equal(store.revision, 1);
  assert.equal(reasons.length, 1);

  storageDomain.failPut = false;
  storageDomain.failDelete = true;
  await assert.rejects(
    () => store.remove('ecpan:app|u123'),
    (error) => error.code === 'ecpan-policy-unavailable',
  );
  assert.equal(store.revision, 1);
  assert.equal(store.get('ecpan:app|u123').freeResponse, false);
  assert.equal(reasons.length, 1);
  assert.equal(table.has(ecpanPolicyKey('ecpan:app|u123')), true);

  // 落盘恢复后旧规则仍是权威，且下一次成功写入正常推进。
  storageDomain.failDelete = false;
  await store.set('ecpan:app|u123', { freeResponse: true });
  assert.equal(store.revision, 2);
  assert.equal(store.get('ecpan:app|u123').freeResponse, true);
  assert.equal(reasons.length, 2);
});

test('并发 set 串行：revision 1→2，最终记录是两次补丁的合并结果', async () => {
  const store = createPolicyStore();
  const service = createPolicyService({ store });
  const seen = [];
  service.onChange((reason) => seen.push([reason, service.admissionSnapshot().revision]));
  const first = service.set('ecpan:app|u123', {
    mode: 'allowlist', users: [{ id: '123', canExecuteCommands: false }], freeResponse: false,
    steerRequiresCommand: false, privateOnlyCommands: false,
  });
  const second = service.set('ecpan:app|u123', { freeResponse: true });
  await Promise.all([first, second]);
  assert.deepEqual(seen, [['set', 1], ['set', 2]]);
  assert.equal(store.revision, 2);
  assert.equal(service.admissionSnapshot().revision, 2);
  assert.deepEqual(service.get('ecpan:app|u123'), {
    chatKey: 'ecpan:app|u123',
    mode: 'allowlist',
    users: [{ id: '123', canExecuteCommands: false }],
    freeResponse: true,
    steerRequiresCommand: false,
    privateOnlyCommands: false,
  });
});

test('admissionSnapshot：version 1、revision、records 按 chatKey 升序且只含公开记录；失败时永不抛', async () => {
  const store = createPolicyStore();
  const service = createPolicyService({ store });
  await service.set('ecpan:app|u200', {
    mode: 'allowlist', users: [{ id: '200', canExecuteCommands: false }], freeResponse: false,
    steerRequiresCommand: false, privateOnlyCommands: false,
  });
  await service.set('ecpan:app|g100', {
    mode: 'allowlist', users: [{ id: '100', canExecuteCommands: false }], freeResponse: false,
    steerRequiresCommand: false, privateOnlyCommands: false,
  });
  const snap = service.admissionSnapshot();
  assert.equal(snap.version, 1);
  assert.equal(snap.revision, 2);
  assert.deepEqual(snap.records.map((record) => record.chatKey), ['ecpan:app|g100', 'ecpan:app|u200']);
  for (const record of snap.records) {
    assert.deepEqual(Object.keys(record).sort(), [
      'chatKey', 'freeResponse', 'mode', 'privateOnlyCommands', 'steerRequiresCommand', 'users',
    ]);
  }
  await store.close();
  assert.deepEqual(service.admissionSnapshot(), { version: 1, revision: 2, records: [] });

  const broken = createPolicyService({
    store: {
      get revision() { return 7; },
      list() { throw new Error('boom'); },
      status() { throw new Error('boom'); },
      onChange() { return () => {}; },
    },
  });
  assert.deepEqual(broken.admissionSnapshot(), { version: 1, revision: 7, records: [] });
  const status = broken.status();
  assert.equal(status.admission, true);
  assert.equal(status.admissionContractVersion, 1);
  assert.equal(status.connectorGate, 'absent');
  assert.equal(status.available, false);
});

test('service.status：connectorGate 三态与 admission 字段；探测抛错/非法值视为 absent', () => {
  const store = createPolicyStore();
  for (const [provided, expected] of [
    ['supported', 'supported'], ['unsupported', 'unsupported'], ['absent', 'absent'],
    [undefined, 'absent'], ['weird', 'absent'],
  ]) {
    const status = createPolicyService({ store, connectorGate: () => provided }).status();
    assert.equal(status.admission, true);
    assert.equal(status.admissionContractVersion, 1);
    assert.equal(status.connectorGate, expected);
    assert.equal(status.contractVersion, 1);
  }
  const throwing = createPolicyService({ store, connectorGate: () => { throw new Error('boom'); } });
  assert.equal(throwing.status().connectorGate, 'absent');
  assert.equal(ECPAN_ADMISSION_CONTRACT_VERSION, 1);
});

test('onChange 非函数抛 ecpan-policy-invalid，不重放当前状态，退订幂等', async () => {
  const store = createPolicyStore();
  const service = createPolicyService({ store });
  await service.set('ecpan:app|u1', {
    mode: 'allowlist', users: [], freeResponse: false, steerRequiresCommand: false, privateOnlyCommands: false,
  });
  let calls = 0;
  const off = service.onChange(() => { calls += 1; });
  assert.equal(calls, 0, 'onChange 不重放当前状态');
  assert.throws(() => service.onChange(null), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => service.onChange('nope'), (error) => error.code === 'ecpan-policy-invalid');
  assert.throws(() => store.onChange(null), (error) => error.code === 'ecpan-policy-invalid');
  off();
  off();
  await service.set('ecpan:app|u2', {
    mode: 'allowlist', users: [], freeResponse: false, steerRequiresCommand: false, privateOnlyCommands: false,
  });
  assert.equal(calls, 0);
});

test('hydrate 改变记录集时 revision+1 并回调 hydrate；无变化时不通知、不增 revision', async () => {
  const storageDomain = createFakeStorageDomain();
  const seed = createPolicyStore();
  await seed.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN));
  await seed.set('ecpan:app|u123', DIRECT_PATCH);
  await seed.close();

  const store = createPolicyStore();
  const service = createPolicyService({ store });
  const reasons = [];
  service.onChange((reason) => reasons.push(reason));
  assert.equal(await store.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN)), 'storage');
  assert.deepEqual(reasons, ['hydrate']);
  assert.equal(store.revision, 1);
  assert.equal(service.admissionSnapshot().records.length, 1);

  const again = createPolicyStore();
  assert.equal(await again.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN)), 'storage');
  assert.equal(again.revision, 1);
  assert.equal(await again.hydrate(await storageDomain.open(ECPAN_POLICY_DOMAIN)), 'storage');
  assert.equal(again.revision, 1, '同一记录集重复 hydrate 不增 revision');
});

test('hydrate 读失败：记录清空并返回 memory，不抛错', async () => {
  const store = createPolicyStore();
  await store.set('ecpan:app|u123', DIRECT_PATCH);
  const reasons = [];
  store.onChange((reason) => reasons.push(reason));
  const broken = { table() { return { entries() { throw new Error('broken disk'); } }; } };
  assert.equal(await store.hydrate(broken), 'memory');
  assert.deepEqual(store.list(), []);
  assert.equal(store.backend, 'memory');
  assert.deepEqual(reasons, []);
});
