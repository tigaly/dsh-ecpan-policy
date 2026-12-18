import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Context } from '@deepseek-ai/cordis';
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client';
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';

import { apply, BUNDLE, inject as clientInject } from '../../src/client/index.mjs';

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
        // 两个出口：插件详情页 + 云空间页（子 slot）。断言"只注册一处"是旧契约，
        // 会把"策略配置没出现在云空间页"这个用户可见缺陷当成正确行为固化下来。
        assert.ok(name === 'plugins.bundle.config' || name === 'ecpan-cloud.policy', `unexpected slot ${name}`);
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
  // 正向钉住**两个**出口：详情页 + 云空间页子 slot。只"容忍"第二处注册的话，
  // 哪天这个注册被删掉，测试仍然全绿 —— 而用户看到的正是"策略配置没出现在云空间页"。
  const slots = ctx.registrations.map((entry) => entry?.options?.name);
  assert.ok(slots.includes('plugins.bundle.config'), `detail-page outlet missing: ${slots.join(',')}`);
  assert.ok(slots.includes('ecpan-cloud.policy'), `cloud-space outlet missing: ${slots.join(',')}`);
  const slot = ctx.registrations.find((entry) => entry?.options?.key);
  assert.equal(slot.options.key, BUNDLE);
  assert.equal(slot.options.key, '@tigaly/dsh-ecpan-policy');
  assert.deepEqual(ctx.injections, [['remote.ecpanPolicy', 'slots']]);
  assert.equal(slot.options.inject().mounted, true);
  assert.equal(slot.options.inject().remote.ecpanPolicy, ctx.remote.ecpanPolicy);
});

test('Remote 挂载失败时注册 mounted=false 的降级面板', async () => {
  const ctx = clientContext({ failMount: true });
  await assert.doesNotReject(() => apply(ctx));
  const slot = ctx.registrations.find((entry) => entry?.options?.key);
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
        // 真 Cordis 客户端同样要接受两个出口：详情页 + 云空间页子 slot。
        assert.ok(name === 'plugins.bundle.config' || name === 'ecpan-cloud.policy', `unexpected slot ${name}`);
        factory();
      },
      register(options, component) { registrations.push({ options, component }); return () => {}; },
    });
    client.provide('locale', { register: () => () => {} });
    await client.plugin(clientGateway);
    await client.plugin({ inject: clientInject, apply });

    const slot = registrations.find((entry) => entry?.options?.key);
    assert.equal(slot.options.key, BUNDLE);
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
