#!/usr/bin/env bash
# One case folder from run-case.sh, summarised: each request (base URL or bypass), its auth header kind, status, and the result line.
D=$1
echo "## $(basename $D) exit=$(cat $D/exit-code 2>/dev/null)"
node -e 'for (const l of require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean)) { const o=JSON.parse(l);
 if (o.ev==="proxy-connect") { console.log("  CONNECT", o.target); continue; }
 const a=Object.entries(o.auth||{}).map(([k,v])=>`${k}:${v.scheme}:run=${v.isRunToken}`).join(",")||"no-auth";
 console.log(" ", o.ev, o.method||"", (o.host?o.host:"")+(o.path||o.url||""), o.status??"", a, "beta="+(o.safe?.["anthropic-beta"]||"").split(",").filter(b=>/oauth|claude-code/.test(b)).join("+"), o.model||"", o.why||"", o.answered||"", o.toolResult?("TOOL_RESULT="+JSON.stringify(o.toolResult)):"", o.bodyHasRunToken?"BODY_HAS_RUN_TOKEN":"") }' $D/requests.jsonl
grep -v LISTEN $D/tcp.txt 2>/dev/null | sed 's/^/  tcp /'
grep '"type":"result"' $D/stdout.jsonl | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.trim().split("\n").filter(Boolean)){const o=JSON.parse(l);console.log("  result:",o.subtype,"is_error="+o.is_error,JSON.stringify(o.result).slice(0,200))}})'
[ -s $D/stderr.txt ] && head -c 400 $D/stderr.txt | sed 's/^/  stderr: /'
true
