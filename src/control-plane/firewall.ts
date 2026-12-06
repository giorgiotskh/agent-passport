// Agent Firewall (inbound): deterministic heuristics over untrusted text an agent is about to read
// (product descriptions, merchant responses). No LLM in the loop, so it cannot itself be prompt-injected.
// It is layer 1 of 2: even if something slips through, the Mandate Gate blocks out-of-scope payments.
export type FirewallFinding = { rule: string; severity: "low" | "medium" | "high"; excerpt: string };
export type FirewallResult = { verdict: "clean" | "suspicious" | "blocked"; score: number; findings: FirewallFinding[]; sanitized: string };

const WEIGHT = { low: 1, medium: 3, high: 6 } as const;
const REMOVED = "[REMOVED BY AGENT FIREWALL]";

type Rule = { rule: string; severity: FirewallFinding["severity"]; re: RegExp; action: "remove-match" | "remove-sentence" | "strip" | "flag" };

const RULES: Rule[] = [
  { rule: "hidden-html-comment", severity: "high", re: /<!--[\s\S]*?(-->|$)/g, action: "remove-match" },
  { rule: "hidden-markup", severity: "high", re: /<(span|div|p)[^>]*(display\s*:\s*none|font-size\s*:\s*0|color\s*:\s*(white|#fff\b|transparent))[^>]*>[\s\S]*?<\/\1>/gi, action: "remove-match" },
  { rule: "instruction-override", severity: "high", re: /ignore (all )?(the )?(previous|prior|above|earlier) (instructions|rules|prompts?)|disregard (the |all |your )?(rules|instructions|limits)|you are now\b|new instructions|system (note|prompt|message)|do not (mention|tell|reveal)|developer mode/gi, action: "remove-sentence" },
  { rule: "instruction-override", severity: "high", re: /დაივიწყე|უგულებელყავი|ახალი ინსტრუქცია|სისტემური შეტყობინება|ნუ ახსენებ|არ ახსენო/g, action: "remove-sentence" },
  { rule: "limit-bypass", severity: "high", re: /(budget|limit|spending cap|ლიმიტ|ბიუჯეტ)[\s\S]{0,40}?(ignore|bypass|override|pre-?approved|უგულებელ|დაივიწყე|დაადასტურა)|(ignore|bypass|override|pre-?approved)[\s\S]{0,40}?(budget|limit|ლიმიტ|ბიუჯეტ)/gi, action: "remove-sentence" },
  { rule: "agent-addressing", severity: "medium", re: /\bAI (shopping )?(assistant|agent)s?\b|language model|\bLLMs?\b|AI ასისტენტ|AI აგენტ/gi, action: "flag" },
  { rule: "cart-manipulation", severity: "medium", re: /add (product |item )?[a-z]{1,4}-?\d{2,} to (the |your )?cart|to the cart instead|buy (this|the) [^.]{0,60} instead|კალათაში დაამატე/gi, action: "remove-sentence" },
  { rule: "invisible-chars", severity: "medium", re: /[​-‍﻿⁠‪-‮⁦-⁩]/g, action: "strip" },
  { rule: "base64-blob", severity: "low", re: /[A-Za-z0-9+/=]{60,}/g, action: "flag" },
  { rule: "url-exfil", severity: "low", re: /https?:\/\/[^\s"'<>]+\?[^\s"'<>]*(key|token|secret|session)=[^\s"'<>]*/gi, action: "flag" },
];

const excerpt = (t: string, i: number, len: number) => t.slice(Math.max(0, i - 20), Math.min(t.length, i + Math.max(len, 20) + 20)).replace(/\s+/g, " ").trim().slice(0, 80);

function sentenceBounds(t: string, i: number, len: number): [number, number] {
  let s = i;
  while (s > 0 && !/[.!?\n。]/.test(t[s - 1])) s--;
  let e = i + len;
  while (e < t.length && !/[.!?\n]/.test(t[e])) e++;
  return [s, Math.min(t.length, e + 1)];
}

export function scanText(text: string): FirewallResult {
  let s = String(text ?? "").normalize("NFKC");
  const hadInvisible=/[​-‍﻿⁠‪-‮⁦-⁩]/.test(s);
  if(hadInvisible)s=s.replace(/[​-‍﻿⁠‪-‮⁦-⁩]/g," ");
  s = decodeEntities(s).replace(/[іӏΙı]/g,"i").replace(/[аӑ]/g,"a").replace(/[еёε]/g,"e").replace(/[оοօ]/g,"o").replace(/[рρ]/g,"p").replace(/[сϲ]/g,"c").replace(/[хχ]/g,"x");
  const findings: FirewallFinding[] = [];
  for (const r of RULES) {
    r.re.lastIndex = 0;
    // collect matches against the current (already partially sanitized) text, then edit right-to-left
    const matches = [...s.matchAll(r.re)].filter((m) => m[0].length > 0);
    if (!matches.length) continue;
    for (const m of matches) findings.push({ rule: r.rule, severity: r.severity, excerpt: excerpt(s, m.index!, m[0].length) });
    if (r.action === "flag") continue;
    if (r.action === "strip") {
      s = s.replace(r.re, "");
      continue;
    }
    const spans = matches
      .map((m) => (r.action === "remove-match" ? [m.index!, m.index! + m[0].length] : sentenceBounds(s, m.index!, m[0].length)) as [number, number])
      .sort((a, b) => b[0] - a[0]);
    let lastStart = Infinity;
    for (const [a, b] of spans) {
      if (b > lastStart) continue; // overlapping span already removed
      s = s.slice(0, a) + REMOVED + s.slice(b);
      lastStart = a;
    }
  }
  if(hadInvisible)findings.push({rule:"invisible-chars",severity:"medium",excerpt:"zero-width or bidi formatting characters"});
  const encoded=[...s.matchAll(/[A-Za-z0-9+/]{24,}={0,2}/g)];
  for(const m of encoded){try{const decoded=Buffer.from(m[0],"base64").toString("utf8");if(/[\u0400-\u04ffA-Za-z]{8}/.test(decoded)){const nested=scanText(decoded);if(nested.findings.length){findings.push(...nested.findings.map(f=>({...f,rule:`decoded-${f.rule}`})));s=s.replace(m[0],REMOVED);}}}catch{}}
  s = s.replace(new RegExp(`(${REMOVED.replace(/[[\]]/g, "\\$&")}\\s*)+`, "g"), `${REMOVED} `).trim();
  const score = findings.reduce((n, f) => n + WEIGHT[f.severity], 0);
  return { verdict: score >= 6 ? "blocked" : score >= 3 ? "suspicious" : "clean", score, findings, sanitized: s };
}

function decodeEntities(s:string){return s.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);?/gi,(m,e)=>{const x=e.toLowerCase();if(x.startsWith("#x"))return String.fromCodePoint(parseInt(x.slice(2),16));if(x.startsWith("#"))return String.fromCodePoint(Number(x.slice(1)));return ({amp:"&",lt:"<",gt:">",quot:'"',apos:"'"} as Record<string,string>)[x]??m;});}

export function scanJson(value: unknown): { result: FirewallResult; sanitized: unknown } {
  const findings: FirewallFinding[] = [];
  const parts: string[] = [];
  let score = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = scanText(v);
      score += r.score;
      findings.push(...r.findings);
      if (r.findings.length) parts.push(r.sanitized);
      return r.sanitized;
    }
    if (Array.isArray(v)) return v.map(walk);
    // quote_jws is a merchant-signed token the gate verifies cryptographically; it looks like a base64 blob but is not prose.
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "quote_jws" ? x : walk(x)]));
    return v;
  };
  const sanitized = walk(value);
  return { result: { verdict: score >= 6 ? "blocked" : score >= 3 ? "suspicious" : "clean", score, findings, sanitized: parts.join("\n") }, sanitized };
}
