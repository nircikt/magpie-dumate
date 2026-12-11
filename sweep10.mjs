import fs from "node:fs"
const files=["index.mjs","scripts/cli.mjs",...fs.readdirSync("src").filter(f=>f.endsWith(".mjs")).map(f=>"src/"+f)]
const pats=[
 ["NUM-COAERCE", /Number\((?!\s*\))[^)]*\?\?[^)]*\)|Number\([a-z]+\?\.[A-Za-z_]+\)/],
 ["PROTO-ASSIGN", /\w+\[(?:entry\.id|k|key|id|name|m\[1\])\]\s*=/],
 ["RESPONSE-REBUILD", /new Response\([^)]*headers:\s*res\.headers/],
 ["ISO-UNGUARDED", /toISOString\(\)/],
 ["COOKIE-SPLIT", /split\(";"\)/],
 ["DEFAULT-DESTRUCTURE", /function\s+\w+\(\{[^}]*\}\s*=\s*\{\}\)/],
 ["SILENT-WRITE", /writeJson\([^)]*\)\s*$/],
]
for(const [tag,re] of pats){
  console.log("=== "+tag+" ===")
  for(const f of files){
    const L=fs.readFileSync(f,"utf8").split("\n")
    L.forEach((l,i)=>{ if(re.test(l)) console.log("  "+f+":"+(i+1)+"  "+l.trim().slice(0,150)) })
  }
}
