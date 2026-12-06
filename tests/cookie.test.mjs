import { test } from "node:test"
import assert from "node:assert/strict"
import {
  buildCookieHeader,
  extractCsrfToken,
  hasRequiredCookies,
  parseCookieHeader,
  pickEssentialCookies,
} from "../src/cookie.mjs"

test("buildCookieHeader: 域过滤 + 引号规则 + ; 连接", () => {
  const cookies = [
    { name: "BAIDUID", value: "abc", domain: ".baidu.com" },
    { name: "bce-sessionid", value: "xyz", domain: ".bce.baidu.com" },
    { name: "other", value: "1", domain: ".example.com" },
    { name: "quoted", value: "a b", domain: "", path: "/" },
    { name: "wc", value: '"raw"', domain: "" },
  ]
  const header = buildCookieHeader(cookies, "console.bce.baidu.com")
  assert.equal(header, 'BAIDUID=abc; bce-sessionid=xyz; quoted="a b"; wc=raw')
})

test("buildCookieHeader: 空数组返回空串", () => {
  assert.equal(buildCookieHeader([], "console.bce.baidu.com"), "")
  assert.equal(buildCookieHeader(null, "console.bce.baidu.com"), "")
})

test("extractCsrfToken: 只认域匹配的 bce-user-info 并去引号", () => {
  const cookies = [
    { name: "bce-user-info", value: '"tok123"', domain: ".bce.baidu.com" },
    { name: "bce-user-info", value: "wrong", domain: ".example.com" },
  ]
  assert.equal(extractCsrfToken(cookies, "console.bce.baidu.com"), "tok123")
  assert.equal(extractCsrfToken(cookies, "console.example.com"), "wrong")
  assert.equal(extractCsrfToken([], "console.bce.baidu.com"), "")
})

test("hasRequiredCookies: 任一必需 cookie 即可", () => {
  assert.equal(hasRequiredCookies([{ name: "bce-sessionid", value: "x" }]), true)
  assert.equal(hasRequiredCookies([{ name: "bce-long-term-sessionid", value: "x" }]), true)
  assert.equal(hasRequiredCookies([{ name: "BAIDUID", value: "x" }]), false)
  assert.equal(hasRequiredCookies([]), false)
})

test("parseCookieHeader: 解析粘贴的 Cookie 头", () => {
  const parsed = parseCookieHeader('BAIDUID=abc; bce-sessionid="q x"; empty=')
  assert.deepEqual(parsed, [
    { name: "BAIDUID", value: "abc" },
    { name: "bce-sessionid", value: "q x" },
    { name: "empty", value: "" },
  ])
})

test("pickEssentialCookies: 只留关键 cookie", () => {
  const cookies = [
    { name: "BAIDUID", value: "a" },
    { name: "bce-sessionid", value: "b" },
    { name: "bce-user-info", value: "c" },
    { name: "unrelated-tracker", value: "d" },
  ]
  const picked = pickEssentialCookies(cookies)
  assert.deepEqual(picked.map((c) => c.name), ["BAIDUID", "bce-sessionid", "bce-user-info"])
})
