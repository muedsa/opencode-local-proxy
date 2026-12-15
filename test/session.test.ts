import assert from "node:assert/strict";
import test from "node:test";

import {
	type DeriveSessionInput,
	deriveSession,
	getPathValue,
	hashSession,
	SESSION_HEADER,
	sanitizeSessionId,
} from "../src/session.ts";

const HINTS = ["x-session-id", "x-conversation-id", "x-chat-id", "x-thread-id"];
const BODY_KEYS = [
	"metadata.session_id",
	"metadata.user_id",
	"session_id",
	"conversation_id",
	"user",
];

function derive(overrides: Partial<DeriveSessionInput> = {}) {
	return deriveSession({
		toolName: "web-tool",
		headers: {},
		body: null,
		hintHeaders: HINTS,
		bodyKeys: BODY_KEYS,
		...overrides,
	});
}

test("客户端自带的 x-opencode-session 原样透传", () => {
	const result = derive({
		headers: { [SESSION_HEADER]: "ses_00ff11ee22dd33cc44bb55aa66ff77ee" },
	});
	assert.deepEqual(result, {
		id: "ses_00ff11ee22dd33cc44bb55aa66ff77ee",
		source: "client",
	});
});

test("非法 x-opencode-session 会被忽略并回退", () => {
	const invalid = "bad header with spaces";
	const result = derive({ headers: { [SESSION_HEADER]: invalid } });
	assert.equal(result.source, "tool");
	assert.match(result.id, /^ses_[0-9a-f]{32}$/);
});

test("会话提示头优先于请求体，且按配置顺序选择", () => {
	const result = derive({
		headers: {
			"x-session-id": "session-1",
			"x-conversation-id": "conversation-1",
		},
	});
	assert.equal(result.source, "header:x-session-id");
	assert.equal(result.id, hashSession("web-tool", "session-1"));
});

test("请求体回退顺序：metadata.session_id 优先于 metadata.user_id", () => {
	const result = derive({
		body: { metadata: { session_id: "s-1", user_id: "u-1" } },
	});
	assert.equal(result.source, "body:metadata.session_id");
	assert.equal(result.id, hashSession("web-tool", "s-1"));
});

test("请求体 user 字段也能作为会话提示", () => {
	const result = derive({ body: { user: "user-42" } });
	assert.equal(result.source, "body:user");
	assert.equal(result.id, hashSession("web-tool", "user-42"));
});

test("没有提示时按工具名生成稳定会话", () => {
	const first = derive();
	const second = derive();
	assert.equal(first.id, second.id);
	assert.equal(first.source, "tool");
	assert.equal(first.id, hashSession("web-tool"));
	assert.match(first.id, /^ses_[0-9a-f]{32}$/);
});

test("不同工具或不同提示得到不同会话", () => {
	const a = derive({ toolName: "tool-a" });
	const b = derive({ toolName: "tool-b" });
	assert.notEqual(a.id, b.id);
	assert.notEqual(
		derive({ headers: { "x-session-id": "x" } }).id,
		derive({ headers: { "x-session-id": "y" } }).id,
	);
});

test("数字类型的会话提示会被转成字符串", () => {
	const result = derive({ body: { conversation_id: 12345 } });
	assert.equal(result.source, "body:conversation_id");
	assert.equal(result.id, hashSession("web-tool", "12345"));
});

test("过长的会话提示被忽略", () => {
	const result = derive({ headers: { "x-session-id": "a".repeat(201) } });
	assert.equal(result.source, "tool");
});

test("sanitizeSessionId 只接受可安全放进 HTTP 头的值", () => {
	assert.equal(sanitizeSessionId("ses_abc.def:1-2"), "ses_abc.def:1-2");
	assert.equal(sanitizeSessionId(" ses_abc "), "ses_abc");
	assert.equal(sanitizeSessionId("bad value"), null);
	assert.equal(sanitizeSessionId("a".repeat(129)), null);
	assert.equal(sanitizeSessionId(42), null);
});

test("getPathValue 只读取自有属性", () => {
	assert.equal(getPathValue({ a: { b: 1 } }, "a.b"), 1);
	assert.equal(getPathValue({ a: {} }, "a.b"), undefined);
	assert.equal(getPathValue({ a: null }, "a.b"), undefined);
	assert.equal(getPathValue({}, "toString"), undefined);
});
