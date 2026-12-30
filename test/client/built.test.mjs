import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('构建后的 client.js 实际执行并导出完整中文字典与八个 Remote 端点', async () => {
  const source = await readFile(resolve(root, 'lib/client.js'), 'utf8');
  let registration;
  runInNewContext(source, {
    window: {
      __ModuleLoader__: {
        load(value) { registration = value; },
      },
    },
  });
  assert.equal(registration?.id, '@tigaly/dsh-ecpan-policy');
  assert.equal(typeof registration?.factory, 'function');
  // esbuild 默认把中文写成 \\uXXXX；直接执行产物比搜索原始中文字符更可靠。
  const exported = registration.factory(createRequire(resolve(root, 'package.json')));
  assert.equal(exported.zh.title, '云空间人与群白名单');
  assert.equal(exported.zh.personSearchPlaceholder, '输入人名或手机号搜索');
  assert.equal(exported.zh.groupSearchPlaceholder, '输入群名搜索');
  assert.equal(exported.zh.peopleHint.includes('不会连带删除其他人'), true);
  assert.equal(exported.en.title, 'Cloud Space allowlists');
  assert.equal(exported.zh.personSearchPlaceholder, '输入人名或手机号搜索');
  assert.equal(exported.zh.groupSearchPlaceholder, '输入群名搜索');
  // 0.2.0 准入闸门：新增字典 key 在构建产物中必须存在（中英齐全）。
  for (const key of [
    'gateLabel', 'gateActive', 'gateInactive', 'gateOfficialNote',
    'openConfirmText', 'openConfirmYes', 'openConfirmNo',
  ]) {
    assert.equal(typeof exported.zh[key], 'string', `zh 缺少 ${key}`);
    assert.equal(typeof exported.en[key], 'string', `en 缺少 ${key}`);
  }
  assert.match(exported.zh.gateActive, /由本名单控制/u);
  assert.match(exported.zh.gateInactive, /接入闸门未生效/u);
  assert.match(exported.zh.description, /名单为空时全部拒绝/u);
  assert.equal(exported.translator('zh')('directScope', { name: '李四' }), '所在私聊：李四');
  assert.equal(exported.TYPERT_REMOTE.descriptors.length, 8);
});
