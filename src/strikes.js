// Strikes: moderators give them with /strike, and reaching a set number of them
// triggers whatever step the server configured. Mixed into AutoKickBot.
//
// Everything here runs from a slash command, never from a gateway handler.
// Strikes are kept when someone leaves, so rejoining doesn't clear them.

import {
  botHasPermission,
  canKick,
  canManageRoles,
  outranks,
  BudgetExceeded,
  PERM_ADMINISTRATOR,
  PERM_BAN_MEMBERS,
  PERM_KICK_MEMBERS,
  PERM_MANAGE_ROLES,
  PERM_MODERATE_MEMBERS,
} from './discord.js';
import { DAY_MS, escapeMarkdown, nextStrikeStep, strikeSettings, strikeStepDone, strikeStepFor } from './policy.js';

const STEP_PERMISSIONS = {
  timeout: [PERM_MODERATE_MEMBERS, 'Moderate Members'],
  kick: [PERM_KICK_MEMBERS, 'Kick Members'],
  tempban: [PERM_BAN_MEMBERS, 'Ban Members'],
  ban: [PERM_BAN_MEMBERS, 'Ban Members'],
  role: [PERM_MANAGE_ROLES, 'Manage Roles'],
};
const REMOVES = new Set(['kick', 'tempban', 'ban']);
const HISTORY_LIMIT = 25;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const unix = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;

export const strikeMethods = {
  initStrikes() {
    // One row per /strike give; `count` is how many strikes it was worth.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS strikes (
      id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL, username TEXT, count INTEGER NOT NULL,
      reason TEXT, moderator_id TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS strikes_member ON strikes (guild_id, user_id)');
  },

  forgetGuildStrikes(guildId) {
    this.sql.exec('DELETE FROM strikes WHERE guild_id = ?', guildId);
  },

  /** Strikes given at or before this time have expired (0 = they never do). */
  strikeCutoff(guildId, now = Date.now()) {
    const { expireDays } = strikeSettings(this.getConfig(guildId));
    return expireDays ? now - expireDays * DAY_MS : 0;
  },

  strikeTotal(guildId, userId) {
    return this.sql
      .exec(
        'SELECT COALESCE(SUM(count), 0) AS n FROM strikes WHERE guild_id = ? AND user_id = ? AND created_at > ?',
        guildId,
        userId,
        this.strikeCutoff(guildId),
      )
      .toArray()[0].n;
  },

  /** One member's strikes, newest first. */
  strikeHistory(guildId, userId) {
    const cutoff = this.strikeCutoff(guildId);
    const { expireDays } = strikeSettings(this.getConfig(guildId));
    const rows = this.sql
      .exec(
        `SELECT id, count, reason, moderator_id, created_at FROM strikes
         WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?`,
        guildId,
        userId,
        HISTORY_LIMIT,
      )
      .toArray();
    return {
      total: this.strikeTotal(guildId, userId),
      entries: rows.map((r) => ({
        id: r.id,
        count: r.count,
        reason: r.reason,
        moderatorId: r.moderator_id,
        at: r.created_at,
        expired: r.created_at <= cutoff,
        expiresAt: expireDays ? r.created_at + expireDays * DAY_MS : null,
      })),
    };
  },

  /** Members with the most active strikes. */
  strikeTop(guildId) {
    return this.sql
      .exec(
        `SELECT user_id AS userId, MAX(username) AS username, SUM(count) AS total, MAX(created_at) AS latest FROM strikes
         WHERE guild_id = ? AND created_at > ? GROUP BY user_id ORDER BY total DESC, latest DESC LIMIT ?`,
        guildId,
        this.strikeCutoff(guildId),
        HISTORY_LIMIT,
      )
      .toArray();
  },

  /** Why the bot can't carry out this step (on `member`, or at all when null), or null if it can. */
  strikeStepProblem(meta, botMember, step, member = null) {
    const [perm, name] = STEP_PERMISSIONS[step.type];
    if (!botHasPermission(meta, botMember, perm)) return `I don't have the **${name}** permission`;
    if (step.type === 'role') {
      return canManageRoles(meta, botMember, [step.roleId])
        ? null
        : `<@&${step.roleId}> has to exist and be below my own role`;
    }
    if (!member) return null;
    if (!canKick(meta, botMember, member, perm)) return "their highest role isn't below mine";
    if (step.type === 'timeout' && botHasPermission(meta, member, PERM_ADMINISTRATOR)) {
      return "Discord doesn't allow timing out administrators";
    }
    return null;
  },

  /** For /strike-config: would this step work at all? */
  async checkStrikeStep(guildId, step, budget) {
    const meta = await this.getMeta(guildId, budget);
    const botMember = await this.linkMember(guildId, this.getState('botId'), budget);
    return this.strikeStepProblem(meta, botMember, step);
  },

  /** Why this moderator may not change this member's strikes, or null. `member` is null if they aren't in the server. */
  strikeRefusal(meta, moderator, userId, member) {
    if (userId === moderator.id) return 'self';
    if (userId === meta.ownerId) return 'owner';
    if (member?.bot) return 'bot';
    if (member && moderator.id !== meta.ownerId && !outranks(meta, moderator, member)) return 'rank';
    return null;
  },

  /**
   * Give strikes, then carry out the step they reach (if any). The strike is
   * recorded even when the step fails, and the result says what went wrong.
   */
  async giveStrike(guildId, { userId, count, reason, moderator }, budget) {
    const meta = await this.getMeta(guildId, budget);
    const member = await this.linkMember(guildId, userId, budget);
    if (!member) return { error: 'missing' };
    const refusal = this.strikeRefusal(meta, moderator, userId, member);
    if (refusal) return { error: refusal };
    const botMember = await this.linkMember(guildId, this.getState('botId'), budget);

    // No awaits from here to the insert, so two moderators striking at once each see the right totals.
    const settings = strikeSettings(this.getConfig(guildId));
    const now = Date.now();
    const before = this.strikeTotal(guildId, userId);
    this.sql.exec(
      `INSERT INTO strikes (guild_id, user_id, username, count, reason, moderator_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      guildId,
      userId,
      member.username,
      count,
      reason,
      moderator.id,
      now,
    );
    const total = before + count;
    const step = strikeStepFor(settings.steps, before, total);
    const next = nextStrikeStep(settings.steps, total);
    const until = step?.ms ? now + step.ms : null;

    let failure = step ? this.strikeStepProblem(meta, botMember, step, member) : null;
    let dmSent = null; // null: DMs are off
    const dm = async (applied) => {
      if (!settings.dm) return;
      const text = this.strikeDmText(meta, { count, total, reason, step: applied, until, next });
      dmSent = !(await this.sendDm(userId, text, budget));
    };
    // Once they're out of the server the bot usually can't DM them, so tell them first.
    const dmFirst = step && !failure && REMOVES.has(step.type);
    if (dmFirst) await dm(step);
    if (step && !failure) {
      try {
        await this.applyStrikeStep(guildId, member, step, { total, reason, until }, budget);
      } catch (err) {
        failure = err.message;
        console.warn(`Strike step ${step.type} failed for ${userId} in ${guildId}: ${err.message}`);
      }
    }
    if (!dmFirst) await dm(failure ? null : step);

    const outcome = step ? (failure ? ` ⚠️ Should have been ${strikeStepDone(step)}, but: ${failure}.` : ` They were ${strikeStepDone(step)}.`) : '';
    await this.logStrikeSafely(
      guildId,
      `❗ <@${moderator.id}> gave <@${userId}> (**${escapeMarkdown(member.username)}**) ${plural(count, 'strike')}` +
        `${reason ? `: ${escapeMarkdown(reason)}` : ''}. Total: **${total}**.${outcome}`,
      budget,
    );
    return { username: member.username, total, step, until, failure, next, dmSent };
  },

  strikeDmText(meta, { count, total, reason, step, until, next }) {
    const roleName = (id) => `the **${escapeMarkdown(meta.roles.get(id)?.name ?? 'configured')}** role`;
    const lines = [
      `❗ You were given ${plural(count, 'strike')} in **${escapeMarkdown(meta.name)}**${reason ? `: ${escapeMarkdown(reason)}` : '.'}`,
      `You now have **${plural(total, 'strike')}** there.`,
    ];
    if (step) lines.push(`Because of that, you've been ${strikeStepDone(step, roleName)}${until ? `, until ${unix(until, 'f')}` : ''}.`);
    if (next) lines.push(`At ${plural(next.at, 'strike')} you'll be ${strikeStepDone(next, roleName)}.`);
    return lines.join('\n');
  },

  async applyStrikeStep(guildId, member, step, { total, reason, until }, budget) {
    const path = `/guilds/${guildId}/members/${member.id}`;
    // /strike limits the reason's length, so this always fits Discord's 512 characters.
    const why = `${plural(total, 'strike')}${reason ? ` (latest: ${reason})` : ''}`;

    if (step.type === 'role') {
      if (member.roleIds.includes(step.roleId)) return;
      await this.rest('PUT', `${path}/roles/${step.roleId}`, { reason: `AutoKick: ${why}`, budget });
      return;
    }
    if (step.type === 'timeout') {
      if ((member.timeoutUntil ?? 0) >= until) return; // already timed out for longer
      this.ownTimeouts.set(`${guildId}:${member.id}`, until); // not shared with linked servers
      await this.rest('PATCH', path, {
        body: { communication_disabled_until: new Date(until).toISOString() },
        reason: `AutoKick: ${why}`,
        budget,
      });
      return;
    }

    // Our own removal must never look like a quick leave.
    this.sql.exec('DELETE FROM joins WHERE guild_id = ? AND user_id = ?', guildId, member.id);
    if (step.type === 'kick') {
      await this.rest('DELETE', path, { reason: `AutoKick: ${why}`, budget });
    } else {
      // Recorded before it's placed, so a temporary ban always gets lifted. A permanent
      // one drops any leftover record of an earlier ban, which would lift it.
      if (step.type === 'tempban') this.recordTempBan(guildId, member.id, member.username, until, 'strike');
      else this.forgetTempBan(guildId, member.id);
      this.markOwnBan(guildId, member.id); // not shared with linked servers
      try {
        await this.rest('PUT', `/guilds/${guildId}/bans/${member.id}`, {
          body: { delete_message_seconds: 0 },
          reason:
            `AutoKick: ${why}.` +
            (step.type === 'tempban' ? ` Temporary ban until ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} (UTC).` : ''),
          budget,
        });
      } catch (err) {
        if (step.type === 'tempban') this.forgetTempBan(guildId, member.id);
        throw err;
      }
    }
    this.forgetMember(guildId, member.id);
  },

  /** Remove one entry (by its number, or the newest active one). Doesn't undo a step already carried out. */
  async removeStrike(guildId, { userId, id, moderator }, budget) {
    const refusal = await this.strikeChangeRefusal(guildId, userId, moderator, budget);
    if (refusal) return { error: refusal };
    const { entries } = this.strikeHistory(guildId, userId);
    const entry = id
      ? this.sql.exec('SELECT id, count, reason FROM strikes WHERE id = ? AND guild_id = ? AND user_id = ?', id, guildId, userId).toArray()[0]
      : entries.find((e) => !e.expired);
    if (!entry) return { error: 'none' };
    this.sql.exec('DELETE FROM strikes WHERE id = ?', entry.id);
    const total = this.strikeTotal(guildId, userId);
    await this.logStrikeSafely(
      guildId,
      `↩️ <@${moderator.id}> removed ${plural(entry.count, 'strike')} from <@${userId}>` +
        `${entry.reason ? ` (${escapeMarkdown(entry.reason)})` : ''}. Total: **${total}**.`,
      budget,
    );
    return { id: entry.id, count: entry.count, reason: entry.reason, total };
  },

  /** Delete a member's whole strike history. */
  async clearStrikes(guildId, { userId, moderator }, budget) {
    const refusal = await this.strikeChangeRefusal(guildId, userId, moderator, budget);
    if (refusal) return { error: refusal };
    const { n } = this.sql
      .exec('SELECT COALESCE(SUM(count), 0) AS n FROM strikes WHERE guild_id = ? AND user_id = ?', guildId, userId)
      .toArray()[0];
    if (!n) return { error: 'none' };
    this.sql.exec('DELETE FROM strikes WHERE guild_id = ? AND user_id = ?', guildId, userId);
    await this.logStrikeSafely(guildId, `🧽 <@${moderator.id}> cleared all of <@${userId}>'s strikes (${n}).`, budget);
    return { count: n };
  },

  async strikeChangeRefusal(guildId, userId, moderator, budget) {
    const meta = await this.getMeta(guildId, budget);
    return this.strikeRefusal(meta, moderator, userId, await this.linkMember(guildId, userId, budget));
  },

  /** Post in the strike log channel, if one is set (separate from the inactivity log). */
  async logStrike(guildId, content, budget) {
    const { logChannelId } = strikeSettings(this.getConfig(guildId));
    if (!logChannelId) return;
    await this.rest('POST', `/channels/${logChannelId}/messages`, { body: { content, allowed_mentions: { parse: [] } }, budget });
  },

  async logStrikeSafely(guildId, content, budget) {
    await this.logStrike(guildId, content, budget).catch((err) => {
      if (err instanceof BudgetExceeded) throw err;
      console.warn(`Could not post in the strike log of ${guildId}: ${err.message}`);
    });
  },
};
