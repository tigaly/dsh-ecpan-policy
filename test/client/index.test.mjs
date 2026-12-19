import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Context } from '@deepseek-ai/cordis';
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client';
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';

import { apply, ECPAN_CLOUD_POLICY_SLOT, NS, inject as clientInject } from '../../src/client/index.mjs';

function clientContext({ failMount = false } = {}) {
  const registrations = [];
  const injections = [];
  const warnings = [];
  const ctx = {
    registrations, injections, warnings,
    locale: { register: () => () => {} },
    remote: {
      async $mount() {
        if (failMount) throw new Error('missing gateway');
        ctx.remote.ecpanPolicy = { status: async () => ({}) };
        return () => {};
      },
    },
    slots: {
      inject(name, factory) {
        // 只允许云空间子 slot：插件详情页那一处是对同一份配置的重复渲染，已移除。
        assert.equal(name, 'ecpan-cloud.policy', `unexpected slot ${name}`);
        factory();
      },
      register(options, component) { registrations.push({ options, component }); return () => {}; },
    },
    async inject(names, callback) {
      injections.push(names);
      const scoped = Object.create(ctx);
      scoped.get = (name) => name === 'remote.ecpanPolicy' ? ctx.remote.ecpanPolicy : undefined;
      await callback(scoped);
    },
    effect(factory) { factory(); },
    logger: { warn: (...args) => warnings.push(args) },
  };
  return ctx;
}

test('Client 在已授权的嵌套 Context 读取 Remote，并传入普通命名空间引用', async () => {
  const ctx = clientContext();
  await apply(ctx);
  // 唯一出口是左侧「云空间」页。插件详情页曾经也渲染同一块面板，用户看到的是
  // "同一个配置出现在两个地方"——所以这里既钉住云空间出口存在，也钉住详情页出口不再出现。
  const slots = ctx.registrations.map((entry) => entry?.options?.name);
  assert.deepEqual(slots, [ECPAN_CLOUD_POLICY_SLOT], `only the cloud-space outlet may register, got ${slots.join(',')}`);
  assert.ok(!slots.includes('plugins.bundle.config'), 'the plugin detail page must not render the policy panel again');
  const slot = ctx.registrations[0];
  assert.equal(slot.options.locale, NS);
  assert.deepEqual(ctx.injections, [['remote.ecpanPolicy', 'slots']]);
  assert.equal(slot.options.inject().mounted, true);
  assert.equal(slot.options.inject().remote.ecpanPolicy, ctx.remote.ecpanPolicy);
});

test('Remote 挂载失败时注册 mounted=false 的降级面板', async () => {
  const ctx = clientContext({ failMount: true });
  await assert.doesNotReject(() => apply(ctx));
  const slot = ctx.registrations[0];
  assert.equal(slot.options.name, ECPAN_CLOUD_POLICY_SLOT);
  assert.equal(slot.options.inject().mounted, false);
  assert.deepEqual(slot.options.inject().remote, {});
  assert.equal(ctx.injections.length, 0);
  assert.equal(ctx.warnings.length, 1);
});

test('真实 Cordis Client Context：嵌套 Remote 已授权且面板可渲染', async () => {
  const client = new Context();
  const registrations = [];
  let tree;
  try {
    new TypertRegistry(client);
    client.provide('connection', {
      interactions: 'none', isLoopback: true, generation: { getSnapshot: () => undefined },
      rpc: {
        async call() { return { ok: false, error: { code: 'test-unavailable', message: 'test' } }; },
        open() { throw new Error('no stream expected'); },
      },
      openWebSocket() { throw new Error('no WebSocket expected'); },
    });
    client.provide('slots', {
      inject(name, factory) {
        // 唯一出口是云空间子 slot；详情页那一处已移除。
        assert.equal(name, 'ecpan-cloud.policy', `unexpected slot ${name}`);
        factory();
      },
      register(options, component) { registrations.push({ options, component }); return () => {}; },
    });
    client.provide('locale', { register: () => () => {} });
    await client.plugin(clientGateway);
    await client.plugin({ inject: clientInject, apply });

    const slot = registrations.find((entry) => entry?.options?.name === 'ecpan-cloud.policy');
    assert.ok(slot, `cloud-space outlet missing: ${registrations.map((e) => e?.options?.name).join(',')}`);
    assert.equal(registrations.length, 1, 'the policy panel must register exactly once');
    assert.equal(slot.options.inject().mounted, true);
    await TestRenderer.act(async () => {
      tree = TestRenderer.create(React.createElement(slot.component, {
        ...slot.options.inject(), locale: 'zh', view: 'page',
      }));
      await new Promise((resolve) => setImmediate(resolve));
    });
    const text = JSON.stringify(tree.toJSON());
    assert.match(text, /云空间人与群白名单/u);
    assert.doesNotMatch(text, /Host 未暴露策略 Remote/u);
  } finally {
    if (tree) await TestRenderer.act(async () => { tree.unmount(); });
    await client.fiber.dispose();
  }
});
