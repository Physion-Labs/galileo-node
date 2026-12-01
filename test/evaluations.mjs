import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client, InvalidRequestError, PollTimeoutError, ServerError } from "../dist/index.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});
const ev = (status = "completed") => ({ id: "eval_1", model: "galileo2-pm", status, result: null });
const video = (status = "ready") => ({ id: "vid_1", status, cdn_url: "https://cdn.example/clip.mp4" });
const reservation = (extra = {}) => json({ video_id: "vid_1", upload_path: "/put", ...extra });
const remote = { model: "galileo2-pm", input: { video: { url: "https://example.com/video.mp4" } } };
let dir, clip;
const bytes = Buffer.from("test video bytes");
test.before(async () => {
  dir = await mkdtemp(join(tmpdir(), "client-evaluation-"));
  clip = join(dir, "video.mp4");
  await writeFile(clip, bytes);
});
test.after(async () => rm(dir, { recursive: true, force: true }));

function script(...responses) {
  const calls = [];
  const client = new Client({
    apiKey: "test", baseURL: "https://api.example", uploadBaseURL: "https://storage.example",
    fetch: async (url, init) => {
      const body = init.body instanceof ReadableStream ? await new Response(init.body).arrayBuffer() : init.body;
      calls.push({ url, ...init, body });
      assert.ok(responses.length, `Unexpected call to ${url}`);
      return responses.shift();
    },
  });
  return { client, calls };
}

test("create uploads, validates, submits and polls, without exposing the key to storage", async () => {
  const { client, calls } = script(reservation(), json({}), json(video("processing")),
    json(video()), json(ev("queued")), json(ev()));
  const params = { model: "galileo2-pm", input: { video: { path: clip }, prompt: "A ball rolls." } };
  const result = await client.evaluations.create(params);
  assert.equal(result.status, "completed");
  assert.deepEqual(calls.map(c => [c.method, new URL(c.url).pathname]), [
    ["POST", "/v1/videos"], ["PUT", "/put"], ["POST", "/v1/videos/vid_1/complete"],
    ["GET", "/v1/videos/vid_1"], ["POST", "/v1/evaluations"], ["GET", "/v1/evaluations/eval_1"],
  ]);
  assert.deepEqual(Buffer.from(calls[1].body), bytes);
  assert.equal(calls[1].headers.authorization, undefined);
  assert.deepEqual(JSON.parse(calls[4].body), {
    model: "galileo2-pm", input: { video: { upload_id: "vid_1" }, prompt: "A ball rolls." },
  });
  assert.deepEqual(params.input.video, { path: clip });
});

test("create waits through pending_clip without resubmitting", async () => {
  const { client, calls } = script(json(ev("pending_clip"), 201), json(ev("queued")), json(ev()));
  const result = await client.evaluations.create(remote);
  assert.equal(result.status, "completed");
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
});

for (const method of ["create", "submit"]) {
  test(`${method} never submits a rejected video`, async () => {
    const { client, calls } = script(reservation(), json({}), json(video("failed")));
    await assert.rejects(client.evaluations[method]({ model: "galileo2-pm", input: { video: { path: clip } } }),
      InvalidRequestError);
    assert.equal(calls.length, 3);
  });
  test(`${method} does not repeat an ambiguous submission`, async () => {
    const { client, calls } = script(json({ error: { code: "internal_error", message: "failed" } }, 500));
    await assert.rejects(client.evaluations[method](remote), ServerError);
    assert.equal(calls.length, 1);
  });
}

test("submit reuses a processing upload, waits for validation, then returns the queued ID", async () => {
  const { client, calls } = script(reservation({ skip_upload: true }), json(video("processing")),
    json(video()), json(ev("queued")));
  const result = await client.evaluations.submit({ model: "galileo2-pm", input: { video: { path: clip } } });
  assert.equal(result.status, "queued");
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.method !== "PUT"));
});

for (const source of [{ url: "https://example.com/v.mp4" }, { upload_id: "vid_1" }, { b64_json: "dmlkZW8=" }]) {
  test(`submit ${Object.keys(source)[0]} makes only the submission request`, async () => {
    const { client, calls } = script(json(ev("queued")));
    const result = await client.evaluations.submit({ model: "galileo2-pm", input: { video: source }, metadata: { job: 1 } });
    assert.equal(result.status, "queued");
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0].body), { model: "galileo2-pm", input: { video: source }, metadata: { job: 1 } });
  });
}

for (const status of ["completed", "partial", "failed"]) {
  test(`create returns terminal status ${status}`, async () => {
    const { client, calls } = script(json(ev("queued")), json(ev(status)));
    assert.equal((await client.evaluations.create(remote)).status, status);
    assert.equal(calls.length, 2);
  });
}

test("a poll timeout names the existing ID and does not submit again", async () => {
  const { client, calls } = script(json(ev("queued")), json(ev("processing")));
  await assert.rejects(client.evaluations.create(remote, { timeoutMs: 0 }),
    error => error instanceof PollTimeoutError && error.message.includes("eval_1"));
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
});

test("abort stops polling after submission", async () => {
  const { client, calls } = script(json(ev("queued")));
  const controller = new AbortController();
  const original = client.evaluations.submit.bind(client.evaluations);
  client.evaluations.submit = async (...args) => {
    const result = await original(...args);
    controller.abort();
    return result;
  };
  await assert.rejects(client.evaluations.create(remote, { signal: controller.signal }));
  assert.equal(calls.length, 1);
});

for (const input of [{}, { video: { path: "x", url: "https://example.com/x" } },
  { video: { url: "" } }, { video: { url: 1 } }, { video: { path: "x" }, prompt: 3 },
  { video: { path: "x" }, typo: true }]) {
  test(`invalid input is rejected before upload: ${JSON.stringify(input)}`, async () => {
    const { client, calls } = script();
    await assert.rejects(client.evaluations.create({ model: "galileo2-pm", input }), TypeError);
    assert.equal(calls.length, 0);
  });
}

test("outputRaw fetches raw once after settling, with a longer timeout", async () => {
  const raw = { verdicts: [], intermediates: { object_tracks: { tracks: [] } } };
  const { client, calls } = script(json(ev("queued")), json(ev()), json(raw));
  const result = await client.evaluations.create(remote, { outputRaw: true, initialIntervalMs: 1 });
  assert.deepEqual(result.raw, raw);
  assert.equal(result.raw_pruned, false);
  assert.deepEqual(calls.map(c => new URL(c.url).pathname).slice(-2),
    ["/v1/evaluations/eval_1", "/v1/evaluations/eval_1/raw"]);
});

test("outputRaw reports pruned, and skips failed runs", async () => {
  const pruned = new Response("{}", { headers: { "content-type": "application/json", "x-raw-outputs": "pruned" } });
  const { client, calls } = script(json(ev()), pruned, json(ev("failed")), json(ev()));
  assert.equal((await client.evaluations.retrieve("eval_1", { outputRaw: true })).raw_pruned, true);
  assert.equal((await client.evaluations.retrieve("eval_1", { outputRaw: true })).raw, null);
  assert.equal((await client.evaluations.retrieve("eval_1")).raw, undefined);
  assert.equal(calls.length, 4);
});

test("models() returns galileo2-pm, and create sends it", async () => {
  const pm = { id: "galileo2-pm", object: "model", version: null, detectors: ["prompt_misalignment"],
    input: { formats: ["video/mp4 (H.264 / H.265 (HEVC) / VP9)"], max_duration_sec: 15, max_file_bytes: 52428800 } };
  const done = { ...ev(), model: "galileo2-pm" };
  const { client, calls } = script(json({ object: "list", data: [pm] }),
    json({ ...done, status: "queued" }), json(done));
  const models = await client.account.models();
  assert.deepEqual(models.data.map((m) => m.id), ["galileo2-pm"]);
  const result = await client.evaluations.create({ model: "galileo2-pm",
    input: { video: { url: "https://example.com/v.mp4" }, prompt: "A ball rolls." } });
  assert.equal(JSON.parse(calls[1].body).model, "galileo2-pm");
  assert.equal(result.model, "galileo2-pm");
});

test("galileo-pm, the earlier name, is still sent as given", async () => {
  // The API accepts both names and answers with galileo2-pm.
  const { client, calls } = script(json({ ...ev(), model: "galileo2-pm" }));
  const result = await client.evaluations.submit({ model: "galileo-pm",
    input: { video: { url: "https://example.com/v.mp4" }, prompt: "A ball rolls." } });
  assert.equal(JSON.parse(calls[0].body).model, "galileo-pm");
  assert.equal(result.model, "galileo2-pm");
});

for (const method of ["create", "submit"]) {
  test(`${method} defaults model to galileo2-pm`, async () => {
    // The API requires `model` and offers API keys only galileo2-pm.
    const { client, calls } = script(json({ ...ev(), model: "galileo2-pm" }));
    await client.evaluations[method]({ input: { video: { url: "https://example.com/v.mp4" }, prompt: "A ball rolls." } });
    assert.equal(JSON.parse(calls[0].body).model, "galileo2-pm");
  });
}

test("a retired model is refused as an invalid request", async () => {
  const { client, calls } = script(json({ error: { type: "invalid_request_error", code: "model_not_available",
    message: "galileo-1.0 is not available on the API", request_id: "req_1" } }, 400));
  await assert.rejects(client.evaluations.submit({ model: "galileo-1.0",
    input: { video: { url: "https://example.com/v.mp4" }, prompt: "A ball rolls." } }),
  (e) => e instanceof InvalidRequestError && e.code === "model_not_available");
  assert.equal(calls.length, 1);
});

test("a completed galileo2-pm run without visual-glitch fields is returned as sent", async () => {
  const body = { ...ev(), model: "galileo2-pm",
    detectors: [{ detector: "prompt_misalignment", status: "completed" }],
    result: { glitches: [], summary: { num_glitches: 2, has_prompt_misalignment: true } } };
  const { client } = script(json(body));
  const got = await client.evaluations.retrieve("eval_1");
  assert.deepEqual(got.result.summary, { num_glitches: 2, has_prompt_misalignment: true });
});
