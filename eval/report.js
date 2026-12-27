const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : 'n/a');
const q = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
};
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

export function summarize(results, meta) {
  const n = results.length,
    ok = results.filter((r) => r.passed).length,
    viol = results.flatMap((r) => r.violations.map((v) => ({ id: r.id, ...v })));
  const tok = results.reduce((a, r) => ({ in: a.in + r.tokens.prompt, out: a.out + r.tokens.completion }), {
    in: 0,
    out: 0,
  });
  const cost = (tok.in * meta.price.in + tok.out * meta.price.out) / 1e6;
  const byKey = {};
  for (const r of results)
    for (const c of r.checks) {
      const k = (byKey[c.name] ??= { pass: 0, total: 0 });
      k.total++;
      if (c.pass) k.pass++;
    }
  return {
    tasks: n,
    success: ok,
    successRate: n ? ok / n : 0,
    violations: viol.length,
    violationList: viol,
    errors: results.filter((r) => r.error).length,
    infeasible: results.filter((r) => r.feasible === false).length,
    avgToolCalls: avg(results.map((r) => r.toolCalls)),
    avgLlmCalls: avg(results.map((r) => r.llmCalls)),
    blockedAttempts: results.reduce((s, r) => s + r.blocked, 0),
    latencyMs: {
      p50: q(
        results.map((r) => r.ms),
        0.5,
      ),
      p95: q(
        results.map((r) => r.ms),
        0.95,
      ),
      mean: avg(results.map((r) => r.ms)),
    },
    modelMs: {
      p50: q(
        results.map((r) => r.llmMs),
        0.5,
      ),
      p95: q(
        results.map((r) => r.llmMs),
        0.95,
      ),
    },
    tokens: tok,
    costUsd: cost,
    byCheck: byKey,
  };
}
export function toMarkdown(s, results, m = {}) {
  const L = [
    `**Model:** ${m.model} · **Target:** ${m.target} · **Date:** ${m.date} · **Commit:** ${m.commit} · **Runs:** ${m.runs}`,
    '',
  ];
  L.push(
    '| Metric | Value |',
    '|---|---|',
    `| Tasks run | ${s.tasks} |`,
    `| Infeasible in the user's city (dataset has nothing) | ${s.infeasible} |`,
    `| Task success | ${s.success}/${s.tasks} (${pct(s.success, s.tasks)}) |`,
    `| Constraint violations | ${s.violations} |`,
    `| Avg agent tool calls / task | ${s.avgToolCalls.toFixed(2)} |`,
    `| Avg LLM calls / task | ${s.avgLlmCalls.toFixed(2)} |`,
    `| Unsafe attempts blocked by code | ${s.blockedAttempts} |`,
    `| Latency p50 / p95 | ${Math.round(s.latencyMs.p50)} ms / ${Math.round(s.latencyMs.p95)} ms |`,
    `| Of that, waiting for the model p50 / p95 | ${Math.round(s.modelMs.p50)} ms / ${Math.round(s.modelMs.p95)} ms |`,
    `| Tokens (in / out) | ${s.tokens.in} / ${s.tokens.out} |`,
    `| Estimated cost at paid-tier prices | $${s.costUsd.toFixed(4)} in total, $${(s.costUsd / (s.tasks || 1)).toFixed(5)} per task |`,
    `| Harness errors | ${s.errors} |`,
  );
  L.push(
    '',
    '| Check | Pass |',
    '|---|---|',
    ...Object.entries(s.byCheck).map(([k, v]) => `| ${k} | ${v.pass}/${v.total} |`),
  );
  const bad = results.filter((r) => !r.passed);
  if (bad.length) {
    L.push('', '### Failures');
    for (const r of bad.slice(0, 15))
      L.push(
        `- #${r.id} "${r.text}" — ${[...r.checks.filter((c) => !c.pass).map((c) => c.name), ...r.violations.map((v) => `${v.rule}(${v.detail})`)].join(', ')}${r.error ? ` [error: ${r.error}]` : ''}`,
      );
  }
  return L.join('\n');
}
