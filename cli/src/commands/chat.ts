import { randomUUID } from 'node:crypto';
import type { Frame } from '../client.ts';
import type { Ctx } from '../context.ts';
import { CliError, EXIT, usage } from '../errors.ts';
import { listProjects, resolveAgent } from './resolve.ts';

interface Approval { approvalId: string; agentName?: string; toolName?: string; summary?: string; prompt?: string; kind?: string; sessionId?: string; agentId?: string; expiresAt?: number }

function describe(a: Approval): string {
  return a.prompt ?? a.summary ?? `${a.toolName ?? a.kind ?? 'action'}`;
}

async function decide(ctx: Ctx, approvalId: string, decision: 'approve' | 'reject'): Promise<Record<string, unknown>> {
  return (await ctx.request('approval.decide', { approvalId, decision }, (f) => f.type === 'approval.decided' && f.payload.approvalId === approvalId)).payload;
}

/** `pa asks [list] | approve <id> | decline <id>`. Each ask is decided individually. */
export async function asks(ctx: Ctx, verb = 'list'): Promise<void> {
  if (verb === 'list') {
    const approvals = ((await ctx.request('approvals.list', {}, 'approvals.list')).payload.approvals ?? []) as Approval[];
    ctx.out.result({ approvals }, () => ctx.out.table(approvals.map((x) => ({ ...x, what: describe(x), expires: x.expiresAt ? new Date(x.expiresAt).toLocaleTimeString() : '—' })),
      [['approvalId', 'ID'], ['agentName', 'AGENT'], ['what', 'ASKS TO'], ['expires', 'EXPIRES']]));
    return;
  }
  if (verb !== 'approve' && verb !== 'decline' && verb !== 'reject') throw usage(`unknown command: pa asks ${verb}`, 'pa asks [list]|approve <id>|decline <id>');
  const id = ctx.args.need(0, 'ask id');
  const reply = await decide(ctx, id, verb === 'approve' ? 'approve' : 'reject');
  ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} ${verb === 'approve' ? 'Approved' : 'Declined'} ${id}`));
}

/**
 * `pa chat <agent> "<message>" [--continue | --session id]`: streams the reply; tool activity
 * prints as dim lines; each ask for this conversation is answered inline (y/N), never
 * pre-authorized. Exit 0 completed, 7 failed, 8 paused/left waiting.
 * `--compact` summarises the conversation's older messages now (the latest one, or `--session`).
 */
export async function chat(ctx: Ctx): Promise<void> {
  const a = ctx.args;
  const agent = await resolveAgent(ctx, a.need(0, 'agent'));
  const content = a.positional.slice(1).join(' ').trim();
  let sessionId = a.str('session');
  if ((a.bool('continue') || a.bool('compact')) && !sessionId) {
    const reply = (await ctx.request('sessions.list', { agentId: agent.id, limit: 1 }, 'sessions.listed')).payload;
    sessionId = ((reply.sessions ?? []) as Array<{ id: string }>)[0]?.id;
    if (!sessionId) throw new CliError(EXIT.VALIDATION, `no earlier conversation with ${agent.name}`, a.bool('compact') ? 'Start one with `pa chat <agent> "<message>"`.' : 'Drop --continue to start one.');
  }
  if (a.bool('stop')) {
    if (!sessionId) throw usage('--stop needs --session <id> or --continue');
    const reply = (await ctx.request('chat.cancel', { agentId: agent.id, sessionId }, 'chat.cancelled')).payload;
    ctx.out.result(reply, () => ctx.out.line(reply.ok ? `${ctx.out.ok('✓')} Stopped` : 'Nothing was running'));
    return;
  }
  if (a.bool('compact')) {
    const target = sessionId!;
    const reply = (await ctx.request('chat.compact', { agentId: agent.id, sessionId: target },
      (f) => f.type === 'chat.compacted' && f.payload.sessionId === target)).payload;
    const compaction = reply.compaction as { summarizedMessages?: number } | undefined;
    ctx.out.result(reply, () => ctx.out.line(reply.ok
      ? `${ctx.out.ok('✓')} Summarized ${compaction?.summarizedMessages ?? 'the'} earlier messages of session ${target}`
      : String(reply.message ?? reply.reason)));
    if (!reply.ok) {
      throw new CliError(reply.reason === 'NOTHING_TO_COMPACT' || reply.reason === 'TURN_IN_PROGRESS' ? EXIT.VALIDATION : EXIT.RUNTIME,
        String(reply.message ?? reply.reason ?? 'compaction failed'));
    }
    return;
  }
  if (!content) throw usage('missing message', `pa chat ${agent.name} "<message>"`);

  const gw = await ctx.gateway();
  const streamed: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  let pendingAsk: Approval | null = null;
  let leftWaiting = false;
  let lastLabel = '';
  const done = await new Promise<Frame>((resolve, reject) => {
    let idle: NodeJS.Timeout;
    const arm = () => { clearTimeout(idle); idle = setTimeout(() => { off(); reject(new CliError(EXIT.RUNTIME, 'no reply for 10 minutes')); }, 600_000); };
    arm();
    const prompts: Promise<void>[] = [];
    const off = gw.on((f) => {
      const p = f.payload;
      if (f.type === '__closed') { clearTimeout(idle); off(); reject(new CliError(EXIT.UNREACHABLE, 'the phone closed the connection')); return; }
      if (f.type === 'error' || f.type === 'error.forbidden') {
        clearTimeout(idle); off();
        reject(new CliError(f.type === 'error.forbidden' ? EXIT.AUTH : EXIT.RUNTIME, String(p.message ?? 'chat failed'))); return;
      }
      if (f.type === 'chat.created' && !sessionId) { sessionId = String(p.sessionId); return; }
      if (p.sessionId !== undefined && sessionId && p.sessionId !== sessionId) return; // another conversation
      arm();
      if (f.type === 'chat.delta') {
        const blockType = String(p.blockType ?? 'markdown');
        if (blockType === 'markdown') {
          const text = String(p.delta ?? '');
          streamed.push(text);
          if (!ctx.out.json) ctx.out.write(text);
        } else if (blockType === 'tool_call' || blockType === 'browser') {
          let label = '';
          try { const d = JSON.parse(String(p.delta)); label = String(d.name ?? d.toolName ?? d.title ?? d.goal ?? ''); } catch { /* raw */ }
          // One line per new activity; repeated updates of the same card stay quiet.
          if (label && label !== lastLabel) {
            lastLabel = label;
            events.push({ type: blockType, label });
            ctx.out.info(ctx.out.dim(`  · ${label}`));
          }
        }
      } else if (f.type === 'approval.request' && (p.sessionId === sessionId || (!p.sessionId && p.agentId === agent.id))) {
        const ask = p as unknown as Approval;
        pendingAsk = ask;
        events.push({ type: 'ask', approvalId: ask.approvalId, what: describe(ask) });
        if (ctx.prompter.interactive && !ctx.out.json) {
          prompts.push((async () => {
            ctx.out.write('\n');
            const ok = await ctx.prompter.confirm(`${ctx.out.attention('Ask')} ${agent.name} wants to ${describe(ask)}. Allow?`);
            await decide(ctx, ask.approvalId, ok ? 'approve' : 'reject');
            pendingAsk = null;
          })().catch(reject));
        } else {
          leftWaiting = true;
          ctx.out.info(`Ask waiting on the phone: ${describe(ask)} — answer with \`pa asks approve ${ask.approvalId}\` or in the app.`);
        }
      } else if (f.type === 'approval.decided' && pendingAsk && p.approvalId === (pendingAsk as Approval).approvalId) {
        // Answered here, in the app or with `pa asks` from another shell.
        pendingAsk = null;
        leftWaiting = false;
      } else if (f.type === 'chat.done') {
        clearTimeout(idle); off();
        void Promise.all(prompts).then(() => resolve(f));
      }
    });
    // One id per invocation: a resend of this message is recognised and never runs twice.
    gw.send('chat.send', { agentId: agent.id, ...(sessionId ? { sessionId } : {}), content, clientMessageId: randomUUID() });
  });
  const p = done.payload;
  const status = String(p.status ?? 'completed');
  const text = streamed.join('');
  if (!ctx.out.json && text && !text.endsWith('\n')) ctx.out.write('\n');
  ctx.out.result({ sessionId, status, stopReason: p.stopReason, text, events, usage: p.usage, error: p.error ?? null }, () => {
    if (status !== 'completed') ctx.out.info(ctx.out.attention(`(${status}${p.detail ? `: ${String(p.detail)}` : ''})`));
    ctx.out.info(ctx.out.dim(`session ${sessionId} · continue with: pa chat ${agent.name} --continue "…"`));
  });
  if (status === 'failed') {
    const err = p.error as { code?: string; message?: string; projectId?: string } | undefined;
    // A chat stored in another project is not a provider problem: say which project to switch to.
    if (err?.code === 'SESSION_IN_OTHER_PROJECT') {
      const projects = err.projectId ? await listProjects(ctx).catch(() => undefined) : undefined;
      const name = projects?.find((x) => x.id === err.projectId)?.name ?? err.projectId;
      throw new CliError(EXIT.RUNTIME, `the turn failed: ${err.message ?? 'this chat belongs to another project'}`,
        name ? `Run \`pa project switch ${name}\` first, or start a new chat without --session.` : 'Switch to that chat\'s project first, or start a new chat without --session.');
    }
    throw new CliError(EXIT.RUNTIME, `the turn failed: ${err?.message ?? err?.code ?? 'provider error'}`, 'Partial output (if any) is kept in the conversation. Check `pa provider list` / `pa doctor`.');
  }
  if (status === 'paused' || leftWaiting) throw new CliError(EXIT.PARTIAL, status === 'paused' ? 'the turn paused' : 'an ask is still waiting', `Resume with: pa chat ${agent.name} --continue`);
}
