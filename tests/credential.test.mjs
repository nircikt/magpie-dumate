import { test } from "node:test"
import assert from "node:assert/strict"
import { credsOf, cookieHeaderOf } from "../src/credential.mjs"

const HEADER = "BAIDUID=abc; bce-sessionid=xyz"

test("credsOf: access 的 cookie: 前缀优先", () => {
  const auth = { access: `cookie:${HEADER}`, uid: "u1", metadata: { kind: "cookie" } }
  const creds = credsOf(auth)
  assert.equal(creds.cookieHeader, HEADER)
  assert.equal(creds.uid, "u1")
})

test("credsOf: access 被宿主改写时回退 metadata.cookieHeader", () => {
  const auth = {
    access: "garbage-after-host-rewrite",
    uid: "u1",
    metadata: { kind: "cookie", cookieHeader: HEADER },
  }
  const creds = credsOf(auth)
  assert.equal(creds.cookieHeader, HEADER)
})

test("credsOf: 只有 metadata.cookies 数组时重组 cookieHeader", () => {
  const auth = {
    metadata: {
      kind: "cookie",
      cookies: [
        { name: "BAIDUID", value: "abc", domain: ".baidu.com" },
        { name: "bce-sessionid", value: "xyz", domain: ".bce.baidu.com" },
      ],
    },
  }
  const creds = credsOf(auth)
  assert.equal(creds.cookieHeader, HEADER)
})

test("credsOf: 完全无凭据返回空 header 与指纹 uid", () => {
  const creds = credsOf({})
  assert.equal(creds.cookieHeader, "")
  assert.equal(creds.uid, "")
})

test("cookieHeaderOf: access 前缀空串时继续回退", () => {
  assert.equal(
    cookieHeaderOf({ access: "cookie:", metadata: { cookieHeader: HEADER } }),
    HEADER,
  )
})
