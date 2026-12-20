// Hook handler for Claude Code. SKILL.md registers it when /assumption-judge is invoked:
//   UserPromptSubmit -> main('prompt')  sync, records the user's words verbatim
//   Stop             -> main('stop')    async + asyncRewake: judges in the background and
//                                        exits 2 (waking the main agent) only on HALLUCINATION
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  appendLog, earlierText, isManagementTurn, buildPacket, clip, gate, interruptMessage, isJudgeCommand, loadConfig, mergeRepair, repairTimeout,
  priorTraceText, readJSON, readStdin, readTranscript, repairPacket, reviewedReply, runJudge, sessionFile, softNoteMessage,
  softNotes, traceText, turns, urlRepairCandidates, writeJSON,
} from './lib.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function main(mode, projArg) {
  if (process.env.ASSUMPTION_JUDGE_CHILD) return; // the judge's own process never judges itself
  let input = {};
  try { input = JSON.parse((await readStdin()) || '{}'); } catch {}
  const proj = projArg && !projArg.includes('${') && fs.existsSync(projArg) ? projArg : (input.cwd || process.cwd());
  const cfg = loadConfig(proj);
  if (!cfg.enabled) return;

  const sf = sessionFile(proj, input.session_id);
  const st = readJSON(sf, {});

  if (mode === 'prompt') {
    const prompt = String(input.prompt ?? '');
    const { soft_notes: notes, ...rest } = st;
    writeJSON(sf, {
      ...rest,
      prompt,
      prompt_id: input.prompt_id ?? null,
      prompt_at: new Date().toISOString(),
      interrupts: 0,
      skip_turn: isJudgeCommand(prompt),
    });
    // Doubts held back from the last reply ride along with this prompt as context (UserPromptSubmit stdout).
    if (cfg.soft_notes && notes?.length && !isJudgeCommand(prompt)) process.stdout.write(softNoteMessage(notes));
    return;
  }
  if (mode !== 'stop') return;

  // No user prompt recorded yet means the hooks registered mid-turn: this Stop ends the
  // activation turn itself, so there is nothing of the user's to judge against. Skip it.
  if (!st.prompt_at) { writeJSON(sf, { ...st, armed_at: new Date().toISOString() }); return; }
  if (st.skip_turn) return;

  const finalReply = String(input.last_assistant_message ?? '').trim();
  const base = { session: input.session_id, prompt_id: st.prompt_id ?? null };
  // With progress updates judged too, a short closing line ("done") can still end a turn full of claims: check later.
  if (!cfg.judge_progress && finalReply.length < cfg.min_reply_chars) return appendLog(proj, { ...base, decision: 'SKIPPED', why: 'short reply' });
  if ((st.interrupts || 0) >= cfg.max_interrupts) {
    return appendLog(proj, { ...base, decision: 'SKIPPED', why: `interrupt cap ${cfg.max_interrupts} reached for this prompt` });
  }

  await sleep(1500); // the transcript is written asynchronously; give it a moment
  const all = turns(readTranscript(input.transcript_path));
  const turn = all[all.length - 1] || { prompt: '', steps: [], texts: [], model: '' };
  const prompt = st.prompt || turn.prompt;
  if (isJudgeCommand(prompt) || isManagementTurn(turn.steps)) return;
  const model = cfg.model === 'inherit' ? (turn.model || 'inherit') : cfg.model;
  // Progress updates written during the turn make claims too ("118 of 141 passed"); judge them with the final message.
  const reply = reviewedReply(finalReply, turn.texts, { progress: cfg.judge_progress });
  if (reply.length < cfg.min_reply_chars) return appendLog(proj, { ...base, decision: 'SKIPPED', why: 'short reply' });
  const runner = cfg.platform === 'claude-code' ? cfg.runner : 'claude';

  const packet = buildPacket({
    prompt, reply, trace: traceText(turn.steps), cwd: proj, web: cfg.web,
    earlier: earlierText(all, cfg.context_turns), prior: priorTraceText(all, cfg.prior_turns),
  });
  const res = runJudge({ runner, packet, model, cwd: proj, web: cfg.web, maxTurns: cfg.max_turns, timeoutS: cfg.timeout_s });
  const meta = { ms: res.ms, cost_usd: res.cost_usd, turns: res.turns, model };

  if (!res.ok) {
    appendLog(proj, { ...base, ...meta, decision: 'JUDGE_ERROR', error: res.error });
    const cur = readJSON(sf, {});
    if (!cur.error_reported) {
      writeJSON(sf, { ...cur, error_reported: true });
      process.stderr.write(`[assumption-judge] The judge could not run, so your last reply was NOT checked: ${clip(res.error, 400)}\nTell the user once, briefly. Later failures this session are only logged in .assumption-judge/log.jsonl.\n`);
      process.exitCode = 2;
    }
    return;
  }

  let g = gate(res.verdict, { reply, prompt, cwd: proj });

  // A real web catch dropped only because the judge forgot the URL gets one focused follow-up run.
  const repairS = repairTimeout(res.ms || 0, cfg.timeout_s);
  const candidates = cfg.url_repair && cfg.web && repairS ? urlRepairCandidates(g) : [];
  if (candidates.length) {
    const rep = runJudge({ runner, packet: repairPacket({ candidates, reply, prompt, web: cfg.web }), model, cwd: proj, web: cfg.web, maxTurns: Math.min(cfg.max_turns, 15), timeoutS: repairS });
    meta.repair = { tried: candidates.length, ok: rep.ok, ms: rep.ms, cost_usd: rep.cost_usd, error: rep.ok ? undefined : clip(rep.error, 200) };
    if (rep.ok) {
      const before = g.counted.length;
      g = mergeRepair(g, gate(rep.verdict, { reply, prompt, cwd: proj }));
      meta.repair.recovered = g.counted.length - before;
    }
  }

  const notes = cfg.soft_notes ? softNotes(g, cfg.soft_min_confidence) : [];
  // The judge runs in the background for minutes: the user may have sent a new message meanwhile. Then this
  // verdict is about the reply before last, and the state file already belongs to the newer prompt.
  const stNow = readJSON(sf, {});
  const movedOn = stNow.prompt_at !== st.prompt_at;
  appendLog(proj, { ...base, ...meta, decision: g.decision, judge_said: g.judge_said, checked: g.checked, summary: g.summary, counted: g.counted, dropped: g.dropped, ledger: g.ledger, soft_notes: notes.length || undefined, moved_on: movedOn || undefined, reply: clip(reply, 2000) });
  if (!movedOn) {
    // Notes always describe the newest judged reply: an interrupted reply's notes must not outlive its correction.
    const { soft_notes: _old, ...rest } = stNow;
    const keepNotes = g.decision !== 'HALLUCINATION' && notes.length;
    writeJSON(sf, { ...rest, ...(keepNotes ? { soft_notes: notes } : {}), ...(g.decision === 'HALLUCINATION' ? { interrupts: (rest.interrupts || 0) + 1 } : {}) });
  }
  if (g.decision !== 'HALLUCINATION') return;
  // A newer prompt keeps its own interrupt cap; the catch is still raised, marked as being about an older reply.
  process.stderr.write(interruptMessage(g, model, { older: movedOn }));
  process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv[2], process.argv[3]);
}
