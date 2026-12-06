import assert from "node:assert/strict";
import test from "node:test";
import { resolveGeminiWebDispatch } from "../src/vendors/gemini-web.js";

test("Gemini dispatch takes the program and JSON argv as separate values", () => {
  const program = "C:\\Program Files\\nodejs\\node.exe";
  const args = ["C:\\My Scripts\\dispatch.mjs", "", "a & b", "%PATH%", '$HOME "quoted"'];
  assert.deepEqual(resolveGeminiWebDispatch({
    GEMINI_WEB_DISPATCH_PROGRAM: program,
    GEMINI_WEB_DISPATCH_ARGS: JSON.stringify(args),
    GEMINI_WEB_DISPATCH_CMD: "'ignored and unclosed",
  }), { program, args });
  assert.deepEqual(resolveGeminiWebDispatch({ GEMINI_WEB_DISPATCH_PROGRAM: "/usr/bin/node" }), {
    program: "/usr/bin/node", args: [],
  });
  assert.equal(resolveGeminiWebDispatch({}), undefined);
});

test("Gemini dispatch splits legacy quotes and Windows paths while preserving literal shell metacharacters", () => {
  const program = "C:\\Program Files\\nodejs\\node.exe";
  const script = "C:\\My Scripts\\dispatch.mjs";
  const command = `"${program}" '${script}' --name="two words" '' "" 'it'\\''s' %PATH% $HOME *.txt & | > ^`;
  assert.deepEqual(resolveGeminiWebDispatch({ GEMINI_WEB_DISPATCH_CMD: command }), {
    program,
    args: [script, "--name=two words", "", "", "it's", "%PATH%", "$HOME", "*.txt", "&", "|", ">", "^"],
  });
});

test("Gemini dispatch rejects invalid configuration instead of falling back to SMTP or a shell", () => {
  for (const command of ['node "unclosed', "node 'unclosed"]) {
    assert.throws(() => resolveGeminiWebDispatch({ GEMINI_WEB_DISPATCH_CMD: command }), /unclosed quote/);
  }
  for (const args of ["[", '{"flags":[]}', '["good",2]']) {
    assert.throws(() => resolveGeminiWebDispatch({
      GEMINI_WEB_DISPATCH_PROGRAM: "node", GEMINI_WEB_DISPATCH_ARGS: args,
    }), /JSON array of strings/);
  }
  assert.throws(() => resolveGeminiWebDispatch({ GEMINI_WEB_DISPATCH_ARGS: "[]" }), /requires GEMINI_WEB_DISPATCH_PROGRAM/);
  assert.throws(() => resolveGeminiWebDispatch({ GEMINI_WEB_DISPATCH_CMD: '"" arg' }), /nonempty program/);
  assert.throws(() => resolveGeminiWebDispatch({ GEMINI_WEB_DISPATCH_PROGRAM: "node", GEMINI_WEB_DISPATCH_ARGS: '["\\u0000"]' }), /NUL/);
  if (process.platform === "win32") {
    assert.throws(() => resolveGeminiWebDispatch({ GEMINI_WEB_DISPATCH_CMD: "dispatch.cmd" }), /Windows executable/);
  }
});
