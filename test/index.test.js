import assert from "node:assert/strict";
import test from "node:test";
import { repairStream } from "../src/index.js";

const stream = (chunks) =>
	(async function* () {
		for (const chunk of chunks) yield chunk;
	})();

const readUrl = {
	name: "jina__read_url",
	parameters: {
		type: "object",
		required: ["url"],
		properties: {
			url: {
				anyOf: [
					{ type: "string", format: "uri" },
					{ type: "array", items: { type: "string", format: "uri" }, minItems: 1, maxItems: 5 },
				],
			},
			question: { type: "string" },
			topk: { type: "integer" },
		},
	},
};

const searchWeb = {
	name: "jina__search_web",
	parameters: {
		type: "object",
		required: ["query"],
		properties: {
			query: {
				anyOf: [
					{ type: "string" },
					{ type: "array", items: { type: "string" }, minItems: 1, maxItems: 5 },
				],
			},
			num: { type: "integer" },
		},
	},
};

const bash = {
	name: "bash",
	parameters: { type: "object", required: ["command"], properties: { command: { type: "string" } } },
};

const options = { tools: [readUrl, searchWeb, bash] };

const badFinish = {
	type: "finish",
	reason: {
		kind: "error",
		failure: {
			code: "MALFORMED_RESPONSE",
			message: "DeepSeek Messages stream: tool input is invalid JSON",
		},
	},
};

const toolEnd = (index, name, args) => ({
	type: "block-end",
	index,
	block: { type: "tool-call", id: `call_${index}`, name, arguments: args },
});

async function collect(chunks, opts = options, config = {}) {
	const out = [];
	for await (const chunk of repairStream(stream(chunks), opts, config, () => {})) out.push(chunk);
	return out;
}

test("a healthy stream comes out byte for byte", async () => {
	const chunks = [
		{ type: "block-start", index: 0, blockType: "text" },
		{ type: "text-delta", index: 0, text: "hello" },
		{ type: "block-end", index: 0, block: { type: "text", text: "hello" } },
		toolEnd(1, "jina__read_url", '{"url":"https://example.com"}'),
		{ type: "finish", reason: { kind: "tool-calls" } },
	];
	assert.deepEqual(await collect(chunks), chunks);
});

test("repairs an unquoted url and resumes the turn", async () => {
	const chunks = [
		toolEnd(0, "jina__read_url", '{"question": "what is this?", "topk": 3, "url": https://example.com/a}'),
		badFinish,
	];
	const out = await collect(chunks);
	const finish = out.at(-1);
	assert.equal(finish.type, "finish");
	assert.equal(finish.reason.kind, "tool-calls");
	const block = out.find((chunk) => chunk.type === "block-end");
	assert.deepEqual(JSON.parse(block.block.arguments), {
		question: "what is this?",
		topk: 3,
		url: "https://example.com/a",
	});
});

test("repairs an unquoted search query", async () => {
	const out = await collect([
		toolEnd(0, "jina__search_web", '{"query": Bun official docs, "num": 10}'),
		badFinish,
	]);
	assert.equal(out.at(-1).reason.kind, "tool-calls");
	assert.deepEqual(JSON.parse(out.find((chunk) => chunk.type === "block-end").block.arguments), {
		query: "Bun official docs",
		num: 10,
	});
});

test("keeps the original error when a target block cannot be repaired", async () => {
	const chunks = [toolEnd(0, "jina__read_url", '{"url": <<<junk>>> }'), badFinish];
	assert.deepEqual(await collect(chunks), chunks);
});

test("keeps the original error when a non-target block is malformed", async () => {
	const chunks = [
		toolEnd(0, "jina__read_url", '{"url": https://example.com}'),
		toolEnd(1, "bash", '{"command": ls -la}'),
		badFinish,
	];
	assert.deepEqual(await collect(chunks), chunks);
});

test("repairs a target block while a healthy non-target block rides along", async () => {
	const out = await collect([
		toolEnd(0, "jina__read_url", '{"url": https://example.com}'),
		toolEnd(1, "bash", '{"command":"ls -la"}'),
		badFinish,
	]);
	assert.equal(out.at(-1).reason.kind, "tool-calls");
	assert.equal(out.filter((chunk) => chunk.type === "block-end").length, 2);
});

test("refuses a value that is not a parseable uri", async () => {
	const chunks = [toolEnd(0, "jina__read_url", '{"url": not a url}'), badFinish];
	assert.deepEqual(await collect(chunks), chunks);
});

test("refuses a repaired object missing a required key", async () => {
	const chunks = [toolEnd(0, "jina__read_url", '{"question": oops }'), badFinish];
	assert.deepEqual(await collect(chunks), chunks);
});

test("leaves other tools alone even when they are the only broken one", async () => {
	const chunks = [toolEnd(0, "bash", '{"command": ls -la}'), badFinish];
	assert.deepEqual(await collect(chunks), chunks);
});

test("preserves block order across several tool calls", async () => {
	const out = await collect([
		toolEnd(0, "jina__read_url", '{"url":"https://a.example"}'),
		toolEnd(1, "jina__search_web", '{"query": hello there}'),
		badFinish,
	]);
	assert.deepEqual(
		out.filter((chunk) => chunk.type === "block-end").map((chunk) => chunk.index),
		[0, 1],
	);
	assert.equal(out.at(-1).reason.kind, "tool-calls");
});

test("honours a custom tools list", async () => {
	const chunks = [toolEnd(0, "bash", '{"command": ls}'), badFinish];
	const out = await collect(chunks, options, { tools: ["bash"] });
	assert.equal(out.at(-1).reason.kind, "tool-calls");
	assert.deepEqual(JSON.parse(out[0].block.arguments), { command: "ls" });
});

test("flushes held blocks and rethrows when the stream dies", async () => {
	const dying = (async function* () {
		yield toolEnd(0, "jina__read_url", '{"url":"https://example.com"}');
		throw new Error("upstream died");
	})();
	const seen = [];
	await assert.rejects(async () => {
		for await (const chunk of repairStream(dying, options, {}, () => {})) seen.push(chunk);
	}, /upstream died/);
	assert.equal(seen.length, 1);
});

test("an empty tool list falls back to the defaults", async () => {
	const out = await collect([toolEnd(0, "jina__search_web", '{"query": hi}'), badFinish], options, { tools: [] });
	assert.equal(out.at(-1).reason.kind, "tool-calls");
});

test("refuses a repair that invents a property from an unquoted URL", async () => {
	// jsonrepair turns this into {"url":"https://a.com","https":null}: the second
	// URL is eaten as a // comment and the scheme becomes a key.
	const chunks = [toolEnd(0, "jina__read_url", '{"url": https://a.com, https://b.com}'), badFinish];
	assert.deepEqual(await collect(chunks), chunks);
});

test("refuses a repair that turns a site: filter into a property", async () => {
	// jsonrepair reads the bare colon as a key separator:
	// {"query":"deepseek","site":"github.com"}
	const chunks = [toolEnd(0, "jina__search_web", '{"query": "deepseek" site:github.com}'), badFinish];
	assert.deepEqual(await collect(chunks), chunks);
});

test("accepts a repair that keeps the whole query in one string", async () => {
	const out = await collect([toolEnd(0, "jina__search_web", '{"query": deepseek site:github.com}'), badFinish]);
	assert.equal(out.at(-1).reason.kind, "tool-calls");
	assert.deepEqual(JSON.parse(out[0].block.arguments), { query: "deepseek site:github.com" });
});

test("refuses non-http schemes that WHATWG URL happily parses", async () => {
	for (const url of ["mailto:test@example.com", "javascript:alert(1)", "foo:bar"]) {
		const chunks = [toolEnd(0, "jina__read_url", `{"url": ${url}}`), badFinish];
		assert.deepEqual(await collect(chunks), chunks, url);
	}
});

test("refuses an empty array for the url parameter", async () => {
	const chunks = [toolEnd(0, "jina__read_url", '{"url": ['), badFinish];
	assert.deepEqual(await collect(chunks), chunks);
});

test("refuses to repair when the request carries no schema for the tool", async () => {
	const chunks = [toolEnd(0, "jina__read_url", '{"url": https://example.com}'), badFinish];
	assert.deepEqual(await collect(chunks, { tools: [] }), chunks);
});

test("refuses a non-target block that parses to null", async () => {
	// The adapter rejects non-object tool input; JSON.parse alone would not.
	const chunks = [
		toolEnd(0, "jina__read_url", '{"url": https://example.com}'),
		toolEnd(1, "bash", "null"),
		badFinish,
	];
	assert.deepEqual(await collect(chunks), chunks);
});

test("finds the schema when the server prefix differs", async () => {
	// The MCP server name is a deployment detail. A tool advertised as
	// `jinaproxy__read_url` must still validate a `jina__read_url` call, or a
	// renamed server silently turns every repair into a refusal.
	const renamed = {
		name: "jinaproxy__read_url",
		parameters: readUrl.parameters,
	};
	const chunks = [toolEnd(0, "jina__read_url", '{"url": https://example.com}'), badFinish];
	const out = await collect(chunks, { tools: [renamed] });
	assert.equal(out.at(-1).reason.kind, "tool-calls");
	assert.deepEqual(JSON.parse(out[0].block.arguments), { url: "https://example.com" });
});

test("repairs INVALID_TOOL_ARGUMENTS from llm-deepseek with real dual search_web payload", async () => {
	const rawBad =
		'{"num": 10, "query": Chrome scroll anchoring page not at top browser zoom 150% bug}';
	const rawGood =
		'{"num": 10, "query": "browser zoom page load scroll position not top scroll anchoring CSS"}';
	const invalidFinish = {
		type: "finish",
		reason: {
			kind: "error",
			failure: {
				code: "INVALID_TOOL_ARGUMENTS",
				message: `Tool call "mcp__jina__search_web": Unexpected token 'C', ..." "query": Chrome scr"... is not valid JSON\n\nReceived arguments:\n${rawBad}`,
			},
		},
	};
	const out = await collect([
		toolEnd(0, "mcp__jina__search_web", rawBad),
		toolEnd(1, "mcp__jina__search_web", rawGood),
		invalidFinish,
	]);
	assert.equal(out.at(-1).reason.kind, "tool-calls");
	const ends = out.filter((chunk) => chunk.type === "block-end");
	assert.equal(ends.length, 2);
	assert.deepEqual(JSON.parse(ends[0].block.arguments), {
		num: 10,
		query: "Chrome scroll anchoring page not at top browser zoom 150% bug",
	});
	assert.deepEqual(JSON.parse(ends[1].block.arguments), {
		num: 10,
		query: "browser zoom page load scroll position not top scroll anchoring CSS",
	});
});

test("repairs delta-only INVALID_TOOL_ARGUMENTS from llm-pi-ai without block-end", async () => {
	const usageChunk = { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } };
	const invalidFinish = {
		type: "finish",
		reason: {
			kind: "error",
			failure: {
				code: "INVALID_TOOL_ARGUMENTS",
				message: 'Tool call "mcp__jina__search_web": Unexpected token \'C\' is not valid JSON',
			},
		},
	};
	const chunks = [
		{ type: "block-start", index: 0, blockType: "tool-call" },
		{
			type: "tool-call-delta",
			index: 0,
			id: "call_0",
			name: "mcp__jina__search_web",
			argumentsDelta: '{"num": 10, "query": ',
		},
		{
			type: "tool-call-delta",
			index: 0,
			id: "call_0",
			argumentsDelta: "Chrome scroll anchoring bug}",
		},
		toolEnd(1, "mcp__jina__search_web", '{"num": 5, "query": "ok"}'),
		usageChunk,
		invalidFinish,
	];
	const out = await collect(chunks);
	assert.equal(out.at(-1).reason.kind, "tool-calls");
	assert.ok(out.includes(usageChunk));
	const ends = out.filter((chunk) => chunk.type === "block-end");
	assert.deepEqual(
		ends.map((chunk) => chunk.index),
		[0, 1],
	);
	assert.deepEqual(JSON.parse(ends[0].block.arguments), {
		num: 10,
		query: "Chrome scroll anchoring bug",
	});
	assert.deepEqual(JSON.parse(ends[1].block.arguments), { num: 5, query: "ok" });
});

test("passes delta-only llm-pi-ai failures through without synthesizing block-end", async () => {
	const invalidFinish = {
		type: "finish",
		reason: {
			kind: "error",
			failure: {
				code: "INVALID_TOOL_ARGUMENTS",
				message: 'Tool call "bash": Unexpected token \'l\' is not valid JSON',
			},
		},
	};
	const chunks = [
		{ type: "block-start", index: 0, blockType: "tool-call" },
		{
			type: "tool-call-delta",
			index: 0,
			id: "call_0",
			name: "bash",
			argumentsDelta: '{"command": ls -la}',
		},
		invalidFinish,
	];
	assert.deepEqual(await collect(chunks), chunks);
});

test("refuses to swallow INVALID_TOOL_ARGUMENTS when a sibling tool-call block is incomplete", async () => {
	const invalidFinish = {
		type: "finish",
		reason: {
			kind: "error",
			failure: {
				code: "INVALID_TOOL_ARGUMENTS",
				message: 'Tool call "bash": empty arguments',
			},
		},
	};
	const chunks = [
		toolEnd(0, "mcp__jina__search_web", '{"query": hello world}'),
		{ type: "block-start", index: 1, blockType: "tool-call" },
		invalidFinish,
	];
	const out = await collect(chunks);
	assert.equal(out.at(-1), invalidFinish);
	assert.deepEqual(
		out.filter((chunk) => chunk.type === "block-end"),
		[chunks[0]],
	);
});
