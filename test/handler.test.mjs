import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEcpanPolicyHandler,
  ECPAN_COMPOSITION_RESET_REASON,
  ECPAN_CONVERSATION_OWNER,
  ECPAN_FINAL_TEXT_OUTPUT,
  ecpanConversationKey,
  POLICY_TEXTS,
} from '../src/handler.mjs';
import { createPolicyStore } from '../src/store.mjs';

const BOT_RECORD = Object.freeze({
  id: 'bot-1',
  platform: 'ecpan',
  satoriId: 'ecpan:app',
});

const BASE_DISPATCH = Object.freeze({
  agentPreset: 'im-agent',
  cwd: 'D:\\workspace',
  provider: 'mock',
  model: 'model-a',
});

/** 官方 `ImSessions` 里 handler 会用到的那一面，含跨代去重。 */
class MemorySessionHost {
  records = new Map();
  deliveries = [];
  resets = [];

  async ensure(spec) {
    const known = this.records.get(spec.key);
    if (known && known.owner !== spec.owner) throw new Error('ownership');
    const record = {
      ...spec,
      sessionId: known?.sessionId ?? `${spec.key}#0`,
      generation: known?.generation ?? 0,
      createdAt: known?.createdAt ?? 1,
      lastActiveAt: known?.lastActiveAt ?? 1,
    };
    this.records.set(spec.key, record);
    return record;
  }

  get(keyOrId) {
    return this.records.get(keyOrId)
      ?? [...this.records.values()].find((record) => record.sessionId === keyOrId);
  }

  deliveredTo(key, deliveryId) {
    return this.deliveries.find((delivery) => delivery.key === key && delivery.id === deliveryId)?.sessionId;
  }

  async deliver(target, delivery) {
    const record = this.get(target);
    assert.ok(record, 'delivery targets a hosted session');
    if (this.deliveries.some((item) => item.sessionId === record.sessionId && item.id === delivery.id)) return;
    this.deliveries.push({ ...delivery, key: record.key, sessionId: record.sessionId });
  }

  async reset(key, reason, options = {}) {
    const known = this.records.get(key);
    if (!known) return undefined;
    if (options.expectedGeneration !== undefined && known.generation !== options.expectedGeneration) return undefined;
    this.resets.push({ key, reason, options, replaced: known.sessionId });
    const next = {
      ...known,
      generation: known.generation + 1,
      sessionId: `${key}#${known.generation + 1}`,
      createdAt: known.createdAt + 1,
    };
    this.records.set(key, next);
    return known.sessionId;
  }
}

async function harness({ records = [], dispatch = { ...BASE_DISPATCH } } = {}) {
  const sessions = new MemorySessionHost();
  const bot = { ...BOT_RECORD, access: { dispatch, writable: true } };
  const ctx = { im: { sessions }, imConnector: { list: () => [bot] } };
  const store = createPolicyStore({ now: () => new Date('2026-12-15T00:00:00.000Z') });
  for (const { chatKey, ...patch } of records) await store.set(chatKey, patch);
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args) };
  const handler = createEcpanPolicyHandler({ ctx, store, logger });
  return {
    ctx, sessions, store, bot, handler, warnings, logger,
    setDispatch(next) { bot.access = { ...bot.access, dispatch: next }; },
  };
}

function eventFor(h, {
  messageId = 'message-1',
  chatId = 'u123',
  type = 'direct',
  addressed = true,
  self = false,
  platform = 'ecpan',
  senderId = 'u123',
  command = undefined,
  dispatch = h.bot.access.dispatch,
  writable = true,
  replyFails = false,
  sourceId = 'im-connector:bot-1',
} = {}) {
  const message = {
    key: `ecpan:app|${messageId}`,
    chat: { key: `ecpan:app|${chatId}`, ref: { id: chatId, type } },
    sender: { id: senderId, self },
    addressed,
    ...(command === undefined ? {} : { command }),
  };
  const resolved = dispatch === undefined ? undefined : {
    output: 'none', delivery: 'steer', prompt: '', ...dispatch,
  };
  const event = {
    message,
    source: {
      id: sourceId, bot: 'ecpan:app', writable, store: 'all', dispatch: resolved,
    },
    bot: { id: 'ecpan:app', platform },
    deliverCalls: [],
    replies: [],
    async reply(content) {
      if (replyFails) throw new Error('im write failed');
      event.replies.push(content);
      return { status: 'confirmed' };
    },
    async deliver(target, options) {
      event.deliverCalls.push({ target, options });
      await h.sessions.deliver(target, {
        ...options,
        id: options.id ?? message.key,
        content: options.content ?? [message],
      });
    },
  };
  return event;
}

const ignored = async () => ({ kind: 'ignored', reason: 'next' });

const DIRECT_RECORD = Object.freeze({
  chatKey: 'ecpan:app|u123',
  mode: 'allowlist',
  users: [{ id: 'u123', canExecuteCommands: true }],
  freeResponse: false,
  steerRequiresCommand: false,
  privateOnlyCommands: false,
});

const GROUP_RECORD = Object.freeze({
  chatKey: 'ecpan:app|g456',
  mode: 'allowlist',
  users: [{ id: 'member-1', canExecuteCommands: false }],
  freeResponse: true,
  steerRequiresCommand: false,
  privateOnlyCommands: false,
});

test('非 ecpan、机器人自己、以及没有 dispatch 的消息一律放行给下一个监听器', async () => {
  const h = await harness({ records: [DIRECT_RECORD] });
  const cases = [
    eventFor(h, { platform: 'lark' }),
    eventFor(h, { self: true }),
    eventFor(h, { dispatch: undefined }),
  ];
  for (const event of cases) {
    assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'next' });
  }
  assert.equal(h.sessions.records.size, 0);
  assert.equal(h.sessions.deliveries.length, 0);
});

test('有命令权限且私聊的 /new 原样放行给 router 与官方命令插件', async () => {
  const h = await harness({ records: [DIRECT_RECORD] });
  const event = eventFor(h, { command: { name: 'new', rawInput: '' } });
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'next' });
  assert.deepEqual(event.replies, []);
  assert.equal(h.sessions.records.size, 0);
});

test('无命令权限时回一条中文拒绝文案并标记已处理', async () => {
  const h = await harness({
    records: [{ ...DIRECT_RECORD, users: [{ id: 'u123', canExecuteCommands: false }] }],
  });
  const event = eventFor(h, { senderId: 'u123', command: { name: 'new', rawInput: '' } });
  const outcome = await h.handler(event, ignored);
  assert.deepEqual(outcome, { kind: 'handled', by: 'ecpan-policy', sessions: [] });
  assert.deepEqual(event.replies, [POLICY_TEXTS.commandDenied]);
  assert.equal(h.sessions.deliveries.length, 0);
});

test('未配置的聊天：命令也静默拒绝（fail-closed），不回复、不建会话、不 next', async () => {
  const h = await harness();
  const event = eventFor(h, { command: { name: 'stop', rawInput: '' } });
  const outcome = await h.handler(event, ignored);
  assert.deepEqual(outcome, { kind: 'ignored', reason: 'ecpan-policy-denied' });
  assert.deepEqual(event.replies, []);
  assert.equal(h.sessions.records.size, 0);
  assert.equal(h.sessions.deliveries.length, 0);
  assert.equal(h.warnings.length, 0);
});

test('privateOnlyCommands 在群聊拒绝命令，即便发送者本来有权限', async () => {
  const h = await harness({
    records: [{
      chatKey: 'ecpan:app|g456',
      mode: 'allowlist',
      users: [{ id: 'member-1', canExecuteCommands: true }],
      freeResponse: false,
      steerRequiresCommand: false,
      privateOnlyCommands: true,
    }],
  });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', command: { name: 'history', rawInput: '' },
  });
  const outcome = await h.handler(event, ignored);
  assert.equal(outcome.kind, 'handled');
  assert.deepEqual(event.replies, [POLICY_TEXTS.privateOnly]);
});

test('群内免 @ 开启时自行投递，并复用 router 的会话键、owner 与输出渲染器', async () => {
  const h = await harness({ records: [GROUP_RECORD] });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'group-1',
  });
  const outcome = await h.handler(event, ignored);
  const key = ecpanConversationKey('ecpan:app|g456');
  assert.deepEqual(outcome, { kind: 'handled', by: 'ecpan-policy', sessions: [`${key}#0`] });
  const record = h.sessions.records.get(key);
  assert.equal(record.owner, ECPAN_CONVERSATION_OWNER);
  assert.equal(record.chat, 'ecpan:app|g456');
  assert.equal(record.bindings, undefined);
  assert.equal(record.output, ECPAN_FINAL_TEXT_OUTPUT);
  assert.deepEqual(event.deliverCalls, [{
    target: `${key}#0`,
    options: { mode: 'steer', media: true },
  }]);
  assert.equal('id' in event.deliverCalls[0].options, false, '投递 id 必须保持官方默认 message.key');
});

test('同一条群消息第二次到达时按 deliveredTo 去重，不再投递', async () => {
  const h = await harness({ records: [GROUP_RECORD] });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'group-2',
  });
  const first = await h.handler(event, ignored);
  const second = await h.handler(event, ignored);
  assert.deepEqual(second, first);
  assert.equal(event.deliverCalls.length, 1);
  assert.equal(h.sessions.deliveries.length, 1);
});

test('免 @ 关闭时未 @ 的群消息放行，不抢 router 的活', async () => {
  const h = await harness({
    records: [{ ...GROUP_RECORD, freeResponse: false }],
  });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false,
  });
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'next' });
  assert.equal(h.sessions.records.size, 0);
});

test('open 模式下名单外成员也能免 @ 搭话，但命令仍然被拒', async () => {
  const h = await harness({
    records: [{ ...GROUP_RECORD, mode: 'open', users: [] }],
  });
  const free = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'outsider', addressed: false, messageId: 'open-1',
  });
  assert.equal((await h.handler(free, ignored)).kind, 'handled');
  const command = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'outsider', messageId: 'open-2',
    command: { name: 'new', rawInput: '' },
  });
  assert.equal((await h.handler(command, ignored)).kind, 'handled');
  assert.deepEqual(command.replies, [POLICY_TEXTS.commandDenied]);
});

test('allowlist 模式下名单外成员的免 @ 不生效', async () => {
  const h = await harness({ records: [GROUP_RECORD] });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'outsider', addressed: false,
  });
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'ecpan-policy-denied' });
  assert.deepEqual(event.deliverCalls, []);
  assert.deepEqual(event.replies, []);
  assert.equal(h.sessions.records.size, 0);
});

test('steer 门槛开启且发送者无权限时，降级为 followup 投递', async () => {
  const h = await harness({
    records: [{ ...DIRECT_RECORD, users: [{ id: 'u123', canExecuteCommands: false }], steerRequiresCommand: true }],
  });
  const event = eventFor(h);
  const outcome = await h.handler(event, ignored);
  assert.equal(outcome.kind, 'handled');
  assert.deepEqual(event.deliverCalls, [{
    target: ecpanConversationKey('ecpan:app|u123') + '#0',
    options: { mode: 'followup', media: true },
  }]);
});

test('steer 门槛开启但发送者有权限时保持官方 steer（放行给 router）', async () => {
  const h = await harness({
    records: [{ ...DIRECT_RECORD, steerRequiresCommand: true }],
  });
  const event = eventFor(h);
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'next' });
  assert.equal(h.sessions.records.size, 0);
});

test('免 @ 路径同样受 steer 门槛约束：无权限时投递 followup 而不是 steer', async () => {
  const h = await harness({
    records: [{ ...GROUP_RECORD, steerRequiresCommand: true }],
  });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'group-steer',
  });
  const outcome = await h.handler(event, ignored);
  assert.equal(outcome.kind, 'handled');
  assert.deepEqual(event.deliverCalls, [{
    target: ecpanConversationKey('ecpan:app|g456') + '#0',
    options: { mode: 'followup', media: true },
  }]);
});

test('免 @ 路径在发送者有命令权限时仍按 dispatch 的 steer 投递', async () => {
  const h = await harness({
    records: [{
      ...GROUP_RECORD,
      users: [{ id: 'member-1', canExecuteCommands: true }],
      steerRequiresCommand: true,
    }],
  });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'group-steer-ok',
  });
  await h.handler(event, ignored);
  assert.equal(event.deliverCalls[0].options.mode, 'steer');
});

test('免 @ 路径在 steer 门槛关闭时即使发送者无权限也保持 steer', async () => {
  const h = await harness({
    records: [{ ...GROUP_RECORD, steerRequiresCommand: false }],
  });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'group-no-gate',
  });
  await h.handler(event, ignored);
  assert.deepEqual(event.deliverCalls, [{
    target: ecpanConversationKey('ecpan:app|g456') + '#0',
    options: { mode: 'steer', media: true },
  }]);
});

test('免 @ 关闭 + steer 门槛开 + 发送者无权限时，未 @ 的群消息仍然原样放行', async () => {
  const h = await harness({
    records: [{ ...GROUP_RECORD, freeResponse: false, steerRequiresCommand: true }],
  });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'group-no-free',
  });
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'next' });
  assert.deepEqual(event.deliverCalls, []);
  assert.equal(h.sessions.records.size, 0, '门槛不能凭空创建一次投递');
});

test('门槛只降级本来会发生的投递：addressed + 门槛开 + 无权限仍是 followup', async () => {
  const h = await harness({
    records: [{ ...DIRECT_RECORD, users: [{ id: 'u123', canExecuteCommands: false }], steerRequiresCommand: true }],
  });
  const event = eventFor(h);
  assert.equal((await h.handler(event, ignored)).kind, 'handled');
  assert.deepEqual(event.deliverCalls, [{
    target: ecpanConversationKey('ecpan:app|u123') + '#0',
    options: { mode: 'followup', media: true },
  }]);
});

test('免 @ 关 + 门槛开 + 发送者有权限时也不投递未 @ 群消息', async () => {
  const h = await harness({
    records: [{
      ...GROUP_RECORD,
      freeResponse: false,
      steerRequiresCommand: true,
      users: [{ id: 'member-1', canExecuteCommands: true }],
    }],
  });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'group-no-free-perm',
  });
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'next' });
  assert.deepEqual(event.deliverCalls, []);
  assert.equal(h.sessions.records.size, 0);
});

/**
 * 投递判据表（与 README「投递判据」同一张表，机器校验版）。
 *
 * 一句话语义：只有当这一条本来就会投递（addressed 或该群开了 freeResponse）时，
 * 才谈投递模式；否则一律 next()，交回官方链路。
 */
const DELIVERY_MATRIX = Object.freeze([
  { name: 'addressed / 门槛关 / 无权限', addressed: true, freeResponse: false, gate: false, perm: false, outcome: 'next' },
  { name: 'addressed / 门槛开 / 有权限', addressed: true, freeResponse: false, gate: true, perm: true, outcome: 'next' },
  { name: 'addressed / 门槛开 / 无权限', addressed: true, freeResponse: false, gate: true, perm: false, outcome: 'followup' },
  { name: '未@ / 免@关 / 门槛关', addressed: false, freeResponse: false, gate: false, perm: false, outcome: 'next' },
  { name: '未@ / 免@关 / 门槛开 / 有权限', addressed: false, freeResponse: false, gate: true, perm: true, outcome: 'next' },
  { name: '未@ / 免@关 / 门槛开 / 无权限（D4）', addressed: false, freeResponse: false, gate: true, perm: false, outcome: 'next' },
  { name: '未@ / 免@开 / 门槛关 / 无权限', addressed: false, freeResponse: true, gate: false, perm: false, outcome: 'steer' },
  { name: '未@ / 免@开 / 门槛开 / 有权限', addressed: false, freeResponse: true, gate: true, perm: true, outcome: 'steer' },
  { name: '未@ / 免@开 / 门槛开 / 无权限', addressed: false, freeResponse: true, gate: true, perm: false, outcome: 'followup' },
]);

test('投递判据表：addressed × freeResponse × 门槛 × 权限 的九种组合逐一核对', async () => {
  for (const row of DELIVERY_MATRIX) {
    const group = row.addressed === false;
    const chatId = group ? 'g456' : 'u123';
    const h = await harness({
      records: [{
        chatKey: `ecpan:app|${chatId}`,
        mode: 'allowlist',
        users: [{ id: 'u123', canExecuteCommands: row.perm }, { id: 'member-1', canExecuteCommands: row.perm }],
        freeResponse: row.freeResponse,
        steerRequiresCommand: row.gate,
        privateOnlyCommands: false,
      }],
    });
    const event = eventFor(h, {
      chatId,
      type: group ? 'group' : 'direct',
      senderId: group ? 'member-1' : 'u123',
      addressed: row.addressed,
      messageId: `matrix-${row.name}`,
    });
    const outcome = await h.handler(event, ignored);
    if (row.outcome === 'next') {
      assert.deepEqual(outcome, { kind: 'ignored', reason: 'next' }, `${row.name}: 必须交回官方链路`);
      assert.deepEqual(event.deliverCalls, [], `${row.name}: 不得投递`);
    } else {
      assert.equal(outcome.kind, 'handled', `${row.name}: 应由本插件投递`);
      assert.deepEqual(event.deliverCalls.map((call) => call.options.mode), [row.outcome], `${row.name}: 投递模式不符`);
    }
  }
});

test('策略数据损坏时静默按 policy-unavailable 拒绝：命令不回复、不 next、不建会话', async () => {
  const h = await harness({ records: [DIRECT_RECORD] });
  const broken = {
    get: () => null,
    list: () => [],
    async resolve() { return { unavailable: true, reason: 'policy-unavailable' }; },
    status: () => ({ version: 1, backend: 'storage', available: false, chats: 0, damaged: ['ecpan:app|u123'] }),
  };
  const handler = createEcpanPolicyHandler({ ctx: h.ctx, store: broken, logger: h.logger });
  for (const options of [
    { command: { name: 'new', rawInput: '' } },
    { addressed: false },
    {},
  ]) {
    const event = eventFor(h, options);
    assert.deepEqual(await handler(event, ignored), { kind: 'ignored', reason: 'ecpan-policy-unavailable' });
    assert.deepEqual(event.replies, []);
    assert.deepEqual(event.deliverCalls, []);
  }
  assert.equal(h.sessions.records.size, 0);
  assert.equal(POLICY_TEXTS.unavailable.length > 0, true, '常量保留导出但 handler 不再发送');
});

test('策略存储抛错时按 policy-unavailable 静默拒绝（普通消息也不再 next），并记 1 条 warn', async () => {
  const h = await harness({ records: [GROUP_RECORD] });
  const throwing = {
    get: () => null,
    list: () => [],
    async resolve() { throw new Error('storage exploded'); },
    status: () => ({ version: 1, backend: 'memory', available: false, chats: 0, damaged: [] }),
  };
  const handler = createEcpanPolicyHandler({ ctx: h.ctx, store: throwing, logger: h.logger });
  const event = eventFor(h, { chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false });
  assert.deepEqual(await handler(event, ignored), { kind: 'ignored', reason: 'ecpan-policy-unavailable' });
  assert.deepEqual(event.deliverCalls, []);
  assert.deepEqual(event.replies, []);
  assert.equal(h.sessions.records.size, 0);
  assert.equal(h.warnings.length, 1);
});

test('组合变化只重置当前聊天，并带 expectedGeneration 护栏', async () => {
  const h = await harness({
    records: [{ ...DIRECT_RECORD, users: [{ id: 'u123', canExecuteCommands: false }], steerRequiresCommand: true }],
  });
  await h.handler(eventFor(h, { messageId: 'first' }), ignored);
  const key = ecpanConversationKey('ecpan:app|u123');
  const before = h.sessions.records.get(key).sessionId;
  h.setDispatch({ ...BASE_DISPATCH, model: 'model-b' });
  const event = eventFor(h, { messageId: 'second' });
  await h.handler(event, ignored);
  const after = h.sessions.records.get(key);
  assert.equal(after.generation, 1);
  assert.notEqual(after.sessionId, before);
  assert.deepEqual(h.sessions.resets, [{
    key,
    reason: ECPAN_COMPOSITION_RESET_REASON,
    options: { expectedGeneration: 0 },
    replaced: before,
  }]);
});

test('拒绝文案发送失败不会让整条 waterfall 失败', async () => {
  const h = await harness({
    records: [{ ...DIRECT_RECORD, users: [{ id: 'u123', canExecuteCommands: false }] }],
  });
  const event = eventFor(h, {
    senderId: 'u123', command: { name: 'new', rawInput: '' }, replyFails: true,
  });
  const outcome = await h.handler(event, ignored);
  assert.deepEqual(outcome, { kind: 'handled', by: 'ecpan-policy', sessions: [] });
  assert.equal(h.warnings.length, 1);
});

test('拒收未触发的投递异常会回退给 router，而不是变成 handled 的假成功', async () => {
  const h = await harness({ records: [GROUP_RECORD] });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false,
  });
  event.deliver = async () => { throw new Error('session gone'); };
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'next' });
});

test('空名单/无记录：直聊、群 @、群普通、命令一律静默拒绝且零副作用', async () => {
  const emptyLists = [
    [],
    [{
      chatKey: 'ecpan:app|u123', mode: 'allowlist', users: [],
      freeResponse: true, steerRequiresCommand: false, privateOnlyCommands: false,
    }],
    [{
      chatKey: 'ecpan:app|g456', mode: 'allowlist', users: [],
      freeResponse: true, steerRequiresCommand: false, privateOnlyCommands: false,
    }],
  ];
  for (const records of emptyLists) {
    const h = await harness({ records });
    let nextCalls = 0;
    const next = async () => { nextCalls += 1; return { kind: 'ignored', reason: 'next' }; };
    const cases = [
      eventFor(h, { chatId: 'u123', type: 'direct', senderId: '123', addressed: true, messageId: 'd1' }),
      eventFor(h, { chatId: 'g456', type: 'group', senderId: '1001', addressed: true, messageId: 'g1' }),
      eventFor(h, { chatId: 'g456', type: 'group', senderId: '1001', addressed: false, messageId: 'g2' }),
      eventFor(h, {
        chatId: 'g456', type: 'group', senderId: '1001', addressed: true,
        command: { name: 'new', rawInput: '' }, messageId: 'g3',
      }),
      eventFor(h, {
        chatId: 'u123', type: 'direct', senderId: '123', addressed: true,
        command: { name: 'new', rawInput: '' }, messageId: 'd2',
      }),
    ];
    for (const event of cases) {
      assert.deepEqual(await h.handler(event, next), { kind: 'ignored', reason: 'ecpan-policy-denied' });
      assert.deepEqual(event.replies, []);
      assert.deepEqual(event.deliverCalls, []);
    }
    assert.equal(nextCalls, 0, '被拒消息不得 next()');
    assert.equal(h.sessions.records.size, 0, '被拒消息不得建会话');
    assert.equal(h.sessions.deliveries.length, 0);
  }
});

test('直聊名单：裸 sender.id 命中才准入；非名单人/带 u 前缀 ID 均 fail-closed', async () => {
  const h = await harness({
    records: [{ ...DIRECT_RECORD, users: [{ id: '1001', canExecuteCommands: false }] }],
  });
  const admitted = eventFor(h, { senderId: '1001', addressed: true, messageId: 'ok' });
  assert.deepEqual(await h.handler(admitted, ignored), { kind: 'ignored', reason: 'next' });

  const outsider = eventFor(h, { senderId: '2002', addressed: true, messageId: 'no-1' });
  assert.deepEqual(await h.handler(outsider, ignored), { kind: 'ignored', reason: 'ecpan-policy-denied' });
  assert.deepEqual(outsider.replies, []);
  assert.equal(h.sessions.records.size, 0);

  const prefixed = await harness({
    records: [{ ...DIRECT_RECORD, users: [{ id: 'u1001', canExecuteCommands: true }] }],
  });
  const prefixedEvent = eventFor(prefixed, { senderId: '1001', addressed: true, messageId: 'no-2' });
  assert.deepEqual(await prefixed.handler(prefixedEvent, ignored), { kind: 'ignored', reason: 'ecpan-policy-denied' });
  assert.equal(prefixed.sessions.records.size, 0);

  // 另一个用户即便有 canExecuteCommands:true，也不影响本发送者的准入。
  const permsElsewhere = await harness({ records: [DIRECT_RECORD] });
  const command = eventFor(permsElsewhere, {
    senderId: '1001', addressed: true, command: { name: 'new', rawInput: '' }, messageId: 'no-3',
  });
  assert.deepEqual(await permsElsewhere.handler(command, ignored), { kind: 'ignored', reason: 'ecpan-policy-denied' });
  assert.deepEqual(command.replies, []);
});

test('直聊 users=[]（mode 为 open 也一样）一律拒绝；群 allowlist 非成员 addressed/未 @ 都拒绝', async () => {
  const emptyDirect = await harness({
    records: [{ ...DIRECT_RECORD, mode: 'open', users: [], freeResponse: true }],
  });
  const direct = eventFor(emptyDirect, { senderId: '1001', addressed: true });
  assert.deepEqual(await emptyDirect.handler(direct, ignored), { kind: 'ignored', reason: 'ecpan-policy-denied' });
  assert.deepEqual(direct.replies, []);
  assert.equal(emptyDirect.sessions.records.size, 0);

  const group = await harness({ records: [GROUP_RECORD] });
  for (const addressed of [true, false]) {
    const event = eventFor(group, {
      chatId: 'g456', type: 'group', senderId: 'outsider', addressed, messageId: `g-${addressed}`,
    });
    assert.deepEqual(await group.handler(event, ignored), { kind: 'ignored', reason: 'ecpan-policy-denied' });
    assert.deepEqual(event.deliverCalls, []);
    assert.deepEqual(event.replies, []);
  }
  assert.equal(group.sessions.records.size, 0);
});

test('群 open：非名单成员 addressed 被准入（next 给 router），未 @ 且 freeResponse 开启由 policy 投递', async () => {
  const h = await harness({
    records: [{ ...GROUP_RECORD, mode: 'open', users: [], freeResponse: false }],
  });
  const addressed = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'outsider', addressed: true, messageId: 'open-addressed',
  });
  assert.deepEqual(await h.handler(addressed, ignored), { kind: 'ignored', reason: 'next' });
  assert.equal(h.sessions.records.size, 0);

  const free = await harness({
    records: [{ ...GROUP_RECORD, mode: 'open', users: [], freeResponse: true }],
  });
  const event = eventFor(free, {
    chatId: 'g456', type: 'group', senderId: 'outsider', addressed: false, messageId: 'open-free',
  });
  assert.equal((await free.handler(event, ignored)).kind, 'handled');
  assert.equal(free.sessions.deliveries.length, 1);
});

test('freeResponse:true 仅对已准入者生效：allowlist 名单外成员未 @ 群消息被拒且不投递', async () => {
  const h = await harness({ records: [{ ...GROUP_RECORD, freeResponse: true }] });
  const event = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'outsider', addressed: false,
  });
  assert.deepEqual(await h.handler(event, ignored), { kind: 'ignored', reason: 'ecpan-policy-denied' });
  assert.deepEqual(event.deliverCalls, []);
  assert.equal(h.sessions.records.size, 0);
  assert.equal(h.sessions.deliveries.length, 0);
});

test('已准入但无命令权限：命令回复 commandDenied 且 handled；免 @ 仍按已准入成员投递', async () => {
  const h = await harness({ records: [GROUP_RECORD] });
  const command = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: true,
    command: { name: 'new', rawInput: '' }, messageId: 'cmd-denied',
  });
  assert.deepEqual(await h.handler(command, ignored), { kind: 'handled', by: 'ecpan-policy', sessions: [] });
  assert.deepEqual(command.replies, [POLICY_TEXTS.commandDenied]);
  const free = eventFor(h, {
    chatId: 'g456', type: 'group', senderId: 'member-1', addressed: false, messageId: 'free-ok',
  });
  assert.equal((await h.handler(free, ignored)).kind, 'handled');
  assert.equal(h.sessions.deliveries.length, 1);
});

test('rawDispatchOf 认旧的官方 id 与新的 policy source id：output 省略→ecpan-final-text，显式 none→none', async () => {
  for (const sourceId of ['im-connector:bot-1', 'im-connector:bot-1|policy|u123']) {
    for (const [output, expected] of [[undefined, 'ecpan-final-text'], ['none', 'none']]) {
      const dispatch = { ...BASE_DISPATCH };
      if (output !== undefined) dispatch.output = output;
      const h = await harness({
        records: [{
          ...DIRECT_RECORD,
          users: [{ id: 'u123', canExecuteCommands: false }],
          steerRequiresCommand: true,
        }],
        dispatch,
      });
      const event = eventFor(h, { senderId: 'u123', addressed: true, sourceId });
      const outcome = await h.handler(event, ignored);
      assert.equal(outcome.kind, 'handled', `${sourceId} / ${output}`);
      const record = h.sessions.records.get(ecpanConversationKey('ecpan:app|u123'));
      assert.equal(record.output, expected, `${sourceId} / ${String(output)}`);
    }
  }
});

test('存储已关闭时 handler 静默拒绝（ecpan-policy-unavailable），不 next、不回复、不建会话', async () => {
  const h = await harness({ records: [DIRECT_RECORD] });
  await h.store.close();
  let nextCalls = 0;
  const event = eventFor(h, { senderId: 'u123', addressed: true });
  assert.deepEqual(await h.handler(event, async () => { nextCalls += 1; return { kind: 'ignored' }; }), {
    kind: 'ignored', reason: 'ecpan-policy-unavailable',
  });
  assert.equal(nextCalls, 0);
  assert.deepEqual(event.replies, []);
  assert.equal(h.sessions.records.size, 0);
  assert.equal(h.warnings.length, 1);
});
