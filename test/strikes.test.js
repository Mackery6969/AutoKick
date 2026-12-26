// Runs the real strike code (strikes.js, strike-commands.js) against in-memory
// SQLite and a fake Discord that records every request.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { runCommand } from '../src/commands.js';
import { Budget, guildMeta, memberRecord } from '../src/discord.js';
import { linkMethods } from '../src/linking.js';
import { DAY_MS, formatSpan, parseSpan, strikeStepFor } from '../src/policy.js';
import { strikeMethods } from '../src/strikes.js';

const HOUR = 60 * 60_000;
const ALL = String((1n << 1n) | (1n << 2n) | (1n << 28n) | (1n << 40n));

function fakeSql() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*select/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

function setup({ strikes, botPerms = ALL, fail = () => false } = {}) {
  let cfg = strikes ? { strikes } : {};
  const bot = Object.assign({}, linkMethods, strikeMethods);
  bot.sql = fakeSql();
  bot.guildCache = new Map();
  bot.memberCache = new Map();
  bot.calls = [];
  bot.dms = [];
  bot.tempBans = new Map();
  bot.sql.exec('CREATE TABLE joins (guild_id TEXT, user_id TEXT, joined_at INTEGER)');
  bot.initLinks();
  bot.initStrikes();
  bot.guildCache.set('G', guildMeta({
    id: 'G', name: 'Server', owner_id: 'owner',
    roles: [['G', 0, '0'], ['member', 1, '0'], ['mod', 5, '0'], ['admin', 6, '8'], ['bot', 9, botPerms], ['top', 10, '0']].map(
      ([id, position, permissions]) => ({ id, name: id, position, permissions }),
    ),
  }));
  const member = (id, roles, extra = {}) => [id, memberRecord({ user: { id, username: `user_${id}`, ...extra }, roles })];
  const members = new Map([
    member('owner', []), member('modA', ['mod']), member('modB', ['mod']), member('u1', ['member']),
    member('adm', ['admin']), member('boss', ['top']), member('robot', [], { bot: true }), member('self', ['bot'], { bot: true }),
  ]);
  bot.memberCache.set('G', { fetchedAt: Date.now(), members });
  bot.getConfig = () => structuredClone(cfg);
  bot.saveConfig = (_, c) => { cfg = structuredClone(c); };
  bot.getMeta = async (id) => bot.guildCache.get(id);
  bot.getState = () => 'self';
  bot.sendDm = async (userId, content) => { bot.calls.push('DM'); bot.dms.push(content); return null; };
  bot.recordTempBan = (g, u, name, expiresAt, kind) => bot.tempBans.set(u, { expiresAt, kind });
  bot.forgetTempBan = (g, u) => bot.tempBans.delete(u);
  bot.forgetMember = (g, u) => members.delete(u);
  bot.rest = async (method, path, options) => {
    if (path === '/guilds/G/members/gone') throw Object.assign(new Error('HTTP 404'), { status: 404 });
    if (fail(method, path)) throw new Error('Missing Access');
    bot.calls.push(`${method} ${path}`);
    bot.last = options;
  };

  const budget = new Budget(44);
  const api = {
    getConfig: () => bot.getConfig('G'),
    saveConfig: (c) => bot.saveConfig('G', c),
    giveStrike: (s) => bot.giveStrike('G', s, budget),
    removeStrike: (s) => bot.removeStrike('G', s, budget),
    clearStrikes: (s) => bot.clearStrikes('G', s, budget),
    strikeHistory: (u) => bot.strikeHistory('G', u),
    strikeTop: () => bot.strikeTop('G'),
    checkStrikeStep: (s) => bot.checkStrikeStep('G', s, budget),
    logStrike: (c) => bot.logStrike('G', c, budget),
  };
  const run = (name, sub, opts = {}, by = 'modA') =>
    runCommand(
      {
        guild_id: 'G',
        member: { user: { id: by }, roles: members.get(by)?.roleIds ?? [] },
        data: { name, options: [{ type: 1, name: sub, options: Object.entries(opts).map(([n, value]) => ({ name: n, value })) }] },
      },
      api,
    );
  return {
    bot, members, config: () => cfg,
    strike: (sub, opts, by) => run('strike', sub, opts, by),
    conf: (sub, opts) => run('strike-config', sub, opts),
  };
}

test('durations: parse and format', () => {
  assert.deepEqual(['30m', '12 hours', '7D', '2w', 'soon', '5', '-1h'].map(parseSpan), [30 * 60_000, 12 * HOUR, 7 * DAY_MS, 14 * DAY_MS, null, null, null]);
  assert.deepEqual([90 * 60_000, HOUR, 7 * DAY_MS].map(formatSpan), ['90 minutes', '1 hour', '7 days']);
});

test('steps: highest one just reached, nothing in between, last one repeats', () => {
  const steps = [{ at: 2 }, { at: 3 }, { at: 5 }];
  const at = (before, after) => strikeStepFor(steps, before, after)?.at ?? null;
  assert.deepEqual([at(0, 1), at(1, 2), at(3, 4), at(1, 3), at(4, 5), at(5, 6)], [null, 2, null, 3, 5, 5]);
  assert.equal(strikeStepFor([], 0, 9), null);
});

test('with nothing configured a strike is recorded and DMed, and nothing else happens', async () => {
  const { bot, strike } = setup();
  const reply = await strike('give', { member: 'u1', reason: 'spam' });
  assert.match(reply.content, /They now have \*\*1\*\*/);
  assert.deepEqual(bot.calls, ['DM']);
  assert.match(bot.dms[0], /1 strike in \*\*Server\*\*: spam/);
});

test('configured steps run in order', async () => {
  const { bot, strike, conf } = setup();
  await conf('step', { strikes: 3, action: 'ban' });
  await conf('step', { strikes: 1, action: 'timeout', duration: '2h' });
  await conf('step', { strikes: 2, action: 'tempban', duration: '3d' });
  assert.match((await conf('show')).embeds[0].fields[0].value, /1 strike\*\*: timed out for 2 hours\n\*\*2 strikes\*\*: banned for 3 days\n\*\*3 strikes\*\*: banned permanently/);

  await strike('give', { member: 'u1' });
  assert.deepEqual(bot.calls, ['PATCH /guilds/G/members/u1', 'DM']);
  assert.ok(Math.abs(Date.parse(bot.last.body.communication_disabled_until) - Date.now() - 2 * HOUR) < 5000);
  assert.match(bot.dms[0], /timed out for 2 hours, until .*\nAt 2 strikes you'll be banned for 3 days/);

  bot.calls = [];
  const u1 = bot.memberCache.get('G').members.get('u1');
  await strike('give', { member: 'u1' });
  assert.deepEqual(bot.calls, ['DM', 'PUT /guilds/G/bans/u1'], 'DM goes out before the ban');
  assert.equal(bot.tempBans.get('u1').kind, 'strike');
  assert.match(bot.last.reason, /^AutoKick:/, 'so the temporary ban gets lifted');

  bot.memberCache.get('G').members.set('u1', u1); // rejoined: strikes are still there
  await strike('give', { member: 'u1' });
  assert.equal(bot.tempBans.has('u1'), false, 'a permanent ban drops the old temp-ban record');
});

test('role step gives the role; a failing or impossible step keeps the strike and says why', async () => {
  const role = setup({ strikes: { steps: [{ at: 1, type: 'role', roleId: 'mod' }] } });
  await role.strike('give', { member: 'u1' });
  assert.equal(role.bot.calls[0], 'PUT /guilds/G/members/u1/roles/mod');

  const denied = setup({ strikes: { steps: [{ at: 1, type: 'kick' }] }, botPerms: '0' });
  const reply = await denied.strike('give', { member: 'u1' });
  assert.match(reply.content, /should have been kicked.*Kick Members.*still counts/);
  assert.doesNotMatch(denied.bot.dms[0], /been kicked/);

  const broken = setup({ strikes: { steps: [{ at: 1, type: 'ban' }] }, fail: (m) => m === 'PUT' });
  assert.match((await broken.strike('give', { member: 'u1' })).content, /Missing Access/);
  assert.equal(broken.bot.strikeTotal('G', 'u1'), 1);

  const admin = setup({ strikes: { steps: [{ at: 1, type: 'timeout', ms: HOUR }] } });
  assert.match((await admin.strike('give', { member: 'adm' }, 'owner')).content, /timing out administrators/);
});

test('who can be struck: not yourself, bots, the owner, or anyone at or above your role', async () => {
  const { strike, bot } = setup();
  const say = async (sub, member, by) => (await strike(sub, { member }, by)).content;
  assert.match(await say('give', 'modA'), /your own/);
  assert.match(await say('give', 'robot'), /Bots/);
  assert.match(await say('give', 'owner'), /owner/);
  assert.match(await say('give', 'modB'), /highest role/);
  assert.match(await say('give', 'gone'), /isn't in this server/);
  assert.match(await say('clear', 'modA'), /your own/);
  assert.match(await say('give', 'boss', 'owner'), /now have/);
  assert.match(await say('clear', 'boss'), /highest role/);
  assert.equal(bot.strikeTop('G').length, 1);
});

test('expired strikes stop counting but stay in the history', async () => {
  const { bot, strike, conf } = setup();
  await strike('give', { member: 'u1', count: 2, reason: 'old' });
  bot.sql.exec('UPDATE strikes SET created_at = ?', Date.now() - 31 * DAY_MS);
  await conf('expire', { days: 30 });
  assert.match((await strike('give', { member: 'u1', reason: 'new' })).content, /\*\*1\*\*/);
  const text = (await strike('list', { member: 'u1' })).embeds[0].description;
  assert.match(text, /1 active strike\b/);
  assert.match(text, /expired\nold/);
});

test('remove takes the latest or a numbered strike; clear works after they left', async () => {
  const { bot, strike } = setup();
  for (const reason of ['a', 'b', 'c']) await strike('give', { member: 'u1', reason });
  assert.match((await strike('remove', { member: 'u1' })).content, /#3: c.*\*\*2\*\*/);
  assert.match((await strike('remove', { member: 'u1', id: 1 })).content, /#1: a.*\*\*1\*\*/);
  assert.match((await strike('remove', { member: 'modB', id: 2 }, 'owner')).content, /no matching/, "someone else's number");
  bot.sql.exec("UPDATE strikes SET user_id = 'gone'");
  assert.match((await strike('clear', { member: 'gone' })).content, /Cleared/);
  assert.match((await strike('list')).content, /Nobody/);
});

test('settings: DMs off, own log channel, validation, reset', async () => {
  const { bot, strike, conf, config } = setup();
  await conf('dm', { enabled: false });
  await conf('logchannel', { channel: 'C1' });
  bot.calls = [];
  await strike('give', { member: 'u1' });
  assert.deepEqual(bot.calls, ['POST /channels/C1/messages']);
  assert.match(bot.last.body.content, /<@modA> gave <@u1>/);

  const step = async (opts) => (await conf('step', { strikes: 1, ...opts })).content;
  assert.match(await step({ action: 'timeout', duration: '29d' }), /between 1 minute and 28 days/);
  assert.match(await step({ action: 'timeout', duration: 'ages' }), /couldn't read/);
  assert.match(await step({ action: 'kick', duration: '1h' }), /only applies/);
  assert.match(await step({ action: 'role' }), /Pick the/);
  assert.match(await step({ action: 'role', role: 'top' }), /won't work yet/);
  assert.match((await conf('remove-step', { strikes: 1 })).content, /Nothing happens/);
  await conf('reset');
  assert.equal(config().strikes, undefined);
  assert.equal(bot.strikeTotal('G', 'u1'), 1);
});

test('a strike time-out is not shared with linked servers, but a moderator changing it is', async () => {
  const { bot, strike } = setup({ strikes: { steps: [{ at: 1, type: 'timeout', ms: HOUR }] } });
  const share = { ...bot.getConfig(), link: { timeouts: 'both' } };
  bot.saveConfig('G', share);
  bot.sql.exec('INSERT INTO links (guild_a, guild_b, created_at) VALUES (?, ?, ?)', 'G', 'H', 1);
  await strike('give', { member: 'u1' });
  const until = Date.parse(bot.last.body.communication_disabled_until);
  const jobs = () => bot.sql.exec('SELECT kind FROM link_jobs').toArray().length;
  const u1 = bot.memberCache.get('G').members.get('u1');
  bot.onLinkMemberUpdate('G', { ...u1, timeoutUntil: until }, null);
  assert.equal(jobs(), 0);
  bot.onLinkMemberUpdate('G', { ...u1, timeoutUntil: until + HOUR }, until);
  assert.equal(jobs(), 1);
});
