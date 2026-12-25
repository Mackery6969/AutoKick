// /strike (for moderators) and /strike-config (for admins): definitions and
// replies. Storing strikes and carrying out steps happens in strikes.js.

import { DAY_MS, escapeMarkdown, formatSpan, parseSpan, strikeSettings, strikeStepDone } from './policy.js';
import { fitLines } from './targets.js';

const SUB = 1;
const STRING = 3;
const INTEGER = 4;
const BOOLEAN = 5;
const USER = 6;
const CHANNEL = 7;
const ROLE = 8;
const MANAGE_GUILD = String(1 << 5);
const MODERATE_MEMBERS = String(1n << 40n);
const COLOR = 0x5865f2;
const MAX_STEPS = 10;
const MAX_STRIKES = 50;
const MIN_SPAN_MS = 60_000;
const MAX_SPAN_MS = { timeout: 28 * DAY_MS, tempban: 365 * DAY_MS };
const DEFAULT_SPAN_MS = { timeout: 60 * 60_000, tempban: 7 * DAY_MS };

const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const memberOption = (description) => ({ type: USER, name: 'member', description, required: true });
const atOption = (description) => ({ type: INTEGER, name: 'strikes', description, required: true, min_value: 1, max_value: MAX_STRIKES });

export const STRIKE_COMMAND = {
  name: 'strike',
  description: 'Give members strikes and see who has them',
  default_member_permissions: MODERATE_MEMBERS,
  contexts: [0],
  integration_types: [0],
  options: [
    {
      type: SUB,
      name: 'give',
      description: 'Give a member a strike',
      options: [
        memberOption('Who gets the strike'),
        { type: STRING, name: 'reason', description: 'Why (the member sees this if strike DMs are on)', max_length: 300 },
        { type: INTEGER, name: 'count', description: 'How many strikes this is worth (default 1)', min_value: 1, max_value: 10 },
      ],
    },
    {
      type: SUB,
      name: 'remove',
      description: "Take back a member's latest strike, or a specific one",
      options: [
        memberOption('Whose strike to remove'),
        { type: INTEGER, name: 'id', description: 'The number shown in /strike list (default: the latest)', min_value: 1 },
      ],
    },
    { type: SUB, name: 'clear', description: "Delete a member's whole strike history", options: [memberOption('Whose strikes to clear')] },
    {
      type: SUB,
      name: 'list',
      description: "Show one member's strikes, or everyone who has any",
      options: [{ type: USER, name: 'member', description: 'Member to look up (default: everyone with strikes)' }],
    },
  ],
};

export const STRIKE_CONFIG_COMMAND = {
  name: 'strike-config',
  description: 'Set up what strikes do in this server',
  default_member_permissions: MANAGE_GUILD,
  contexts: [0],
  integration_types: [0],
  options: [
    { type: SUB, name: 'show', description: 'Show the strike settings' },
    {
      type: SUB,
      name: 'step',
      description: 'Choose what happens at a number of strikes (replaces the step already there)',
      options: [
        atOption('Number of strikes that triggers it'),
        {
          type: STRING,
          name: 'action',
          description: 'What happens',
          required: true,
          choices: [
            { name: 'Time out', value: 'timeout' },
            { name: 'Kick', value: 'kick' },
            { name: 'Temporary ban (unbanned automatically)', value: 'tempban' },
            { name: 'Permanent ban', value: 'ban' },
            { name: 'Give a role', value: 'role' },
          ],
        },
        {
          type: STRING,
          name: 'duration',
          description: 'Time out / temporary ban: how long, like 30m, 12h or 7d (default 1h / 7d)',
          max_length: 20,
        },
        { type: ROLE, name: 'role', description: 'Give a role: which one' },
      ],
    },
    { type: SUB, name: 'remove-step', description: 'Remove the step at a number of strikes', options: [atOption('Which step')] },
    {
      type: SUB,
      name: 'expire',
      description: 'Choose how long strikes count',
      options: [
        { type: INTEGER, name: 'days', description: 'Days until a strike stops counting (0 = never)', required: true, min_value: 0, max_value: 3650 },
      ],
    },
    {
      type: SUB,
      name: 'dm',
      description: 'Choose whether members get a DM when they get a strike',
      options: [{ type: BOOLEAN, name: 'enabled', description: 'Send DMs (default: on)', required: true }],
    },
    {
      type: SUB,
      name: 'logchannel',
      description: 'Set where strikes are logged (leave empty to turn logging off)',
      options: [{ type: CHANNEL, name: 'channel', description: 'Text channel for strike logs', channel_types: [0, 5] }],
    },
    { type: SUB, name: 'reset', description: 'Put strike settings back to the defaults (strikes already given stay)' },
  ],
};

const REFUSALS = {
  missing: (m) => `${m} isn't in this server.`,
  self: () => "❌ You can't change your own strikes.",
  owner: () => "❌ The server owner can't have strikes.",
  bot: () => "❌ Bots can't have strikes.",
  rank: (m) => `❌ Your highest role has to be above ${m}'s to change their strikes.`,
  none: (m) => `${m} has no matching strikes.`,
};

const stepsText = (steps) =>
  steps.length
    ? steps.map((s) => `**${plural(s.at, 'strike')}**: ${strikeStepDone(s)}`).join('\n') +
      `\nEvery strike past ${steps.at(-1).at} repeats the last step.`
    : 'None yet, so strikes are only recorded. Add one with `/strike-config step`.';

const strikeHandlers = {
  async give({ api, opts, moderator }) {
    const mention = `<@${opts.member}>`;
    const count = opts.count ?? 1;
    const reason = opts.reason?.replace(/\s+/g, ' ').trim() || null;
    const r = await api.giveStrike({ userId: opts.member, count, reason, moderator });
    if (r.error) return { content: REFUSALS[r.error](mention) };
    const lines = [
      `❗ Gave ${mention} (${escapeMarkdown(r.username)}) ${plural(count, 'strike')}${reason ? `: ${escapeMarkdown(reason)}` : ''}. ` +
        `They now have **${r.total}**.`,
    ];
    if (r.step && r.failure) {
      lines.push(`⚠️ They should have been ${strikeStepDone(r.step)}, but it didn't work: ${r.failure}. The strike still counts.`);
    } else if (r.step) {
      lines.push(`They were ${strikeStepDone(r.step)}${r.until ? ` (ends ${ts(r.until)})` : ''}.`);
    }
    if (r.next) lines.push(`Next step: ${strikeStepDone(r.next)} at ${plural(r.next.at, 'strike')}.`);
    if (r.dmSent === false) lines.push("I couldn't DM them (their DMs are probably closed).");
    return { content: lines.join('\n') };
  },

  async remove({ api, opts, moderator }) {
    const mention = `<@${opts.member}>`;
    const r = await api.removeStrike({ userId: opts.member, id: opts.id ?? null, moderator });
    if (r.error) return { content: REFUSALS[r.error](mention) };
    return {
      content:
        `✅ Removed ${plural(r.count, 'strike')} (#${r.id}${r.reason ? `: ${escapeMarkdown(r.reason)}` : ''}) from ${mention}. ` +
        `They now have **${r.total}**. Any time-out, ban or role they already got stays until you lift it.`,
    };
  },

  async clear({ api, opts, moderator }) {
    const mention = `<@${opts.member}>`;
    const r = await api.clearStrikes({ userId: opts.member, moderator });
    if (r.error) return { content: REFUSALS[r.error](mention) };
    return {
      content: `✅ Cleared ${mention}'s strike history (${plural(r.count, 'strike')}). Any time-out, ban or role they already got stays until you lift it.`,
    };
  },

  async list({ api, opts }) {
    if (!opts.member) {
      const top = api.strikeTop();
      if (!top.length) return { content: 'Nobody has any strikes. ✨' };
      const lines = top.map(
        (r) => `• <@${r.userId}> (${escapeMarkdown(r.username ?? 'unknown')}): **${plural(r.total, 'strike')}**, latest ${ts(r.latest)}`,
      );
      return { embeds: [{ title: 'Members with the most strikes', color: COLOR, description: fitLines(lines) }] };
    }
    const { total, entries } = api.strikeHistory(opts.member);
    if (!entries.length) return { content: `<@${opts.member}> has no strikes. ✨` };
    const lines = entries.map((e) => {
      const expiry = e.expired ? ' · expired' : e.expiresAt ? ` · expires ${ts(e.expiresAt)}` : '';
      return (
        `**#${e.id}** ${ts(e.at, 'd')} · ${plural(e.count, 'strike')} by <@${e.moderatorId}>${expiry}\n` +
        `${e.reason ? escapeMarkdown(e.reason) : '*No reason given*'}`
      );
    });
    return {
      embeds: [
        {
          title: 'Strike history',
          color: COLOR,
          description: fitLines([`<@${opts.member}> has **${plural(total, 'active strike')}**.`, '', ...lines]),
          footer: { text: 'Newest first, up to 25. Remove one with /strike remove and its number.' },
        },
      ],
    };
  },
};

const configHandlers = {
  async show({ settings }) {
    return {
      embeds: [
        {
          title: 'Strike settings',
          color: COLOR,
          fields: [
            { name: 'Steps', value: stepsText(settings.steps) },
            { name: 'Strikes expire', value: settings.expireDays ? `After ${plural(settings.expireDays, 'day')}` : 'Never', inline: true },
            { name: 'DM the member', value: settings.dm ? 'On' : 'Off', inline: true },
            { name: 'Log channel', value: settings.logChannelId ? `<#${settings.logChannelId}>` : 'Not set', inline: true },
          ],
        },
      ],
    };
  },

  async step({ api, opts, settings, save, interaction }) {
    const { strikes: at, action: type } = opts;
    const timed = Object.hasOwn(DEFAULT_SPAN_MS, type);
    if (opts.duration && !timed) return { content: '❌ `duration` only applies to time-outs and temporary bans.' };
    if (opts.role && type !== 'role') return { content: '❌ `role` only applies to the **Give a role** action.' };
    const step = { at, type };
    if (timed) {
      step.ms = opts.duration ? parseSpan(opts.duration) : DEFAULT_SPAN_MS[type];
      if (!step.ms) return { content: "❌ I couldn't read that duration. Use a number and a unit, like `30m`, `12h`, `7d` or `2w`." };
      if (step.ms < MIN_SPAN_MS || step.ms > MAX_SPAN_MS[type]) {
        return { content: `❌ That has to be between 1 minute and ${formatSpan(MAX_SPAN_MS[type])}.` };
      }
    }
    if (type === 'role') {
      if (!opts.role) return { content: '❌ Pick the `role` to give.' };
      if (opts.role === interaction.guild_id) return { content: "❌ @everyone can't be given." };
      step.roleId = opts.role;
    }
    const others = settings.steps.filter((s) => s.at !== at);
    if (others.length >= MAX_STEPS) return { content: `❌ You can have at most ${MAX_STEPS} steps. Remove one with \`/strike-config remove-step\` first.` };
    save({ steps: [...others, step].sort((a, b) => a.at - b.at) });

    const lines = [`✅ At **${plural(at, 'strike')}**, members are ${strikeStepDone(step)}. This applies to strikes given from now on.`];
    const problem = await api.checkStrikeStep(step).catch(() => null);
    if (problem) lines.push(`⚠️ This won't work yet: ${problem}. Fix it in Server Settings → Roles.`);
    return { content: lines.join('\n') };
  },

  async 'remove-step'({ opts, settings, save }) {
    const steps = settings.steps.filter((s) => s.at !== opts.strikes);
    if (steps.length === settings.steps.length) return { content: `There's no step at ${plural(opts.strikes, 'strike')}.` };
    save({ steps });
    return { content: `✅ Nothing happens at ${plural(opts.strikes, 'strike')} anymore.\n\n${stepsText(steps)}` };
  },

  async expire({ opts, save }) {
    save({ expireDays: opts.days });
    return {
      content: opts.days
        ? `✅ Strikes stop counting ${plural(opts.days, 'day')} after they're given, including ones already given.`
        : '✅ Strikes never expire. Ones that had expired count again.',
    };
  },

  async dm({ opts, save }) {
    save({ dm: opts.enabled });
    return { content: opts.enabled ? '✅ Members get a DM when they get a strike.' : "✅ Members no longer get a DM when they get a strike." };
  },

  async logchannel({ api, opts, settings, save, moderator }) {
    if (!opts.channel) {
      save({ logChannelId: null });
      return { content: 'Strike logging is now **off**.' };
    }
    save({ logChannelId: opts.channel });
    try {
      await api.logStrike(`📋 Strikes will be logged here (set by <@${moderator.id}>).`);
    } catch (err) {
      save({ logChannelId: settings.logChannelId });
      return {
        content:
          `❌ I couldn't post in <#${opts.channel}> (${err.message}). ` +
          'Give me View Channel and Send Messages there, then try again.',
      };
    }
    return { content: `✅ Strikes will be logged in <#${opts.channel}>.` };
  },

  async reset({ api }) {
    const cfg = api.getConfig();
    delete cfg.strikes;
    api.saveConfig(cfg);
    return { content: '✅ Strike settings are back to the defaults: no steps, no expiry, DMs on, no log channel. Strikes already given stay.' };
  },
};

export function runStrikeCommand(ctx, name, sub) {
  const { api, interaction } = ctx;
  const moderator = { id: interaction.member?.user?.id, roleIds: interaction.member?.roles ?? [] };
  if (name === 'strike') return strikeHandlers[sub]?.({ ...ctx, moderator }) ?? { content: 'Unknown command.' };
  const save = (changes) => {
    const cfg = api.getConfig();
    cfg.strikes = { ...strikeSettings(cfg), ...changes };
    api.saveConfig(cfg);
  };
  const settings = strikeSettings(api.getConfig());
  return configHandlers[sub]?.({ ...ctx, moderator, settings, save }) ?? { content: 'Unknown command.' };
}
