import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { createClient } from "redis";

// [nama, keterangan, parameter (? = opsional; :n angka, :a array, :o objek, :b boolean), kode di Blender web]
const PICK = "if (a.name) { const o = state.objects.find(o => o.name === a.name); if (!o) throw 'Objek tidak ada: ' + a.name; selectObj(o.id); } ";
const DEFS = [
  ["scene_get_state", "Mode, frame, dan daftar objek", "", "return { mode: state.mode, frame: state.frame, selected: getSelected()?.name, objects: state.objects }"],
  ["object_select", "Pilih objek", "name", PICK],
  ["mesh_add", "Tambah mesh: Cube, UV Sphere, Icosphere, Cylinder, Cone, Torus, Plane", "kind", "return addMesh(a.kind)"],
  ["light_add", "Tambah lampu, mis. Point Light", "kind", "return addLight(a.kind)"],
  ["camera_add", "Tambah kamera", "", "addCamera()"],
  ["armature_add", "Tambah armature", "", "addArmature()"],
  ["curve_text_add", "Tambah Text atau curve", "kind", "return addCurveOrText(a.kind)"],
  ["object_update", "Ubah objek: posisi/rotasi/skala {x,y,z}, warna hex, teks, nama baru", "name? loc?:o rot?:o scale?:o color? text? newName?", PICK + "const o = getSelected(); pushUndo(); for (const k of ['loc','rot','scale']) Object.assign(o[k], a[k]); if (a.color) o.material.baseColor = a.color; if (a.text) o.customText = a.text; if (a.newName) o.name = a.newName; return o"],
  ["object_duplicate", "Duplikat (linked opsional)", "name? linked?:b", PICK + "duplicateObject(a.linked)"],
  ["object_delete", "Hapus objek", "name?", PICK + "deleteSelectedObject()"],
  ["object_join", "Gabungkan objek terpilih", "", "joinSelected()"],
  ["transform_apply", "Apply semua transform", "name?", PICK + "applyAllTransforms()"],
  ["transform_mirror", "Mirror objek", "name?", PICK + "mirrorTransform()"],
  ["visibility_toggle", "Tampil/sembunyi di viewport", "name", PICK + "toggleObjVis(getSelected().id)"],
  ["collection_add", "Tambah collection", "", "addCollection()"],
  ["mesh_edit", "Extrude, Bevel, Inset, Subdivide, Loop Cut, dll", "name? op", PICK + "setMode('EDIT'); execMeshFeature(a.op)"],
  ["modifier_add", "Tambah modifier", "name? type", PICK + "addModifier(a.type)"],
  ["modifier_remove", "Hapus modifier berdasarkan urutan", "name? index:n", PICK + "removeModifier(a.index)"],
  ["constraint_add", "Tambah constraint", "name? type", PICK + "addConstraint(a.type)"],
  ["material_set", "Ubah material: baseColor, metallic, roughness, alpha, emissionColor, emissionStrength, dll", "name? props:o", PICK + "Object.assign(getSelected().material, a.props)"],
  ["mode_set", "OBJECT, EDIT, SCULPT, TEXTURE_PAINT", "mode", "setMode(a.mode)"],
  ["select_mode_set", "VERTEX, EDGE, FACE", "mode", "setEditSelectMode(a.mode)"],
  ["tool_set", "MOVE, SCALE, ROTATE, dll", "tool", "setTool(a.tool)"],
  ["sculpt_brush_set", "Pilih brush sculpt", "brush", "setSculptBrush(a.brush)"],
  ["sculpt_stroke", "Sapuan sculpt di posisi viewport (0-1, default tengah)", "x?:n y?:n", "setMode('SCULPT'); applySculptStrokeAtScreen(vpCanvas.clientWidth * (a.x ?? 0.5), vpCanvas.clientHeight * (a.y ?? 0.5))"],
  ["texture_apply", "Terapkan tekstur ke objek terpilih atau semua", "name? all?:b", PICK + "a.all ? applyTextureToAll() : applyTextureToSelected()"],
  ["texture_export", "Download tekstur", "format", "exportTextureFile(a.format)"],
  ["shading_set", "WIREFRAME, SOLID, MATERIAL, RENDERED", "shading", "setShading(a.shading)"],
  ["workspace_set", "Layout, Modeling, Sculpting, UV Editing, Scripting, dll", "workspace", "setWorkspace(a.workspace)"],
  ["editor_set", "Ganti editor, mis. VIEW_3D, UV_EDITOR", "editor", "switchEditor(a.editor)"],
  ["frame_set", "Pindah frame", "frame:n", "setFrame(a.frame)"],
  ["keyframe_add", "Tambah keyframe", "name?", PICK + "addKeyframe()"],
  ["keyframe_remove", "Hapus keyframe", "name?", PICK + "removeKeyframe()"],
  ["play_toggle", "Play/pause animasi", "", "togglePlay()"],
  ["play_stop", "Stop animasi", "", "stopPlay()"],
  ["physics_toggle", "Nyalakan/matikan simulasi fisika", "", "togglePhysicsSim()"],
  ["view_zoom", "Zoom viewport", "delta:n", "zoomViewport(a.delta)"],
  ["view_reset", "Reset kamera viewport", "", "resetCameraView()"],
  ["render_image", "Render gambar", "", "renderStillImage()"],
  ["render_animation", "Preview animasi", "", "renderAnimationPreview()"],
  ["scene_export", "Export scene ke format tertentu", "format", "exportFormat(a.format)"],
  ["undo", "Undo", "", "undo()"],
  ["redo", "Redo", "", "redo()"],
  ["feature_list", "Daftar semua fitur di panel Features", "", "return ALL_FEATURES.map((f, index) => ({ index, ...f }))"],
  ["feature_run", "Jalankan fitur dari feature_list", "index:n", "runFeatureByIndex(a.index)"],
  ["menu_list", "Daftar semua isi menu", "", "return MENUS"],
  ["menu_run", "Jalankan item menu dari menu_list", "key index:n", "runMenuAction(a.key, a.index)"],
  ["run_js", "Jalankan JavaScript bebas di aplikasi, pakai return untuk hasil", "code", null],
];

const TYPES = { n: "number", a: "array", o: "object", b: "boolean" };
const TOOLS = DEFS.map(([name, description, params]) => {
  const properties = {}, required = [];
  for (const p of params.split(" ").filter(Boolean)) {
    const [key, t] = p.split(":");
    const k = key.replace("?", "");
    properties[k] = { type: TYPES[t] || "string" };
    if (!key.endsWith("?")) required.push(k);
  }
  return { name: "blender_" + name, description, inputSchema: { type: "object", properties, required } };
});
TOOLS.push({ name: "blender_screenshot", description: "Lihat viewport sekarang", inputSchema: { type: "object", properties: {} } });

// Data vertex/face dibuang supaya balasan ke AI tidak kebesaran
const slim = (data) =>
  JSON.stringify(data, (k, v) =>
    k === "mesh" && v ? { verts: v.verts?.length, faces: v.faces?.length } : v);

let shared;
function redis() {
  shared ??= (async () => {
    const c = createClient({ url: process.env.REDIS_URL || process.env.KV_URL });
    c.on("error", (e) => console.error("redis", e.message));
    await c.connect();
    return c;
  })().catch((e) => { shared = undefined; throw e; });
  return shared;
}
async function subscriber(channel, onMessage) {
  const sub = (await redis()).duplicate();
  sub.on("error", (e) => console.error("redis", e.message));
  await sub.connect();
  await sub.subscribe(channel, onMessage);
  return sub;
}

// Kirim perintah ke Blender web milik ID ini lewat Redis, lalu tunggu balasannya
async function call(user, name, args) {
  const id = randomUUID();
  let done;
  const reply = new Promise((resolve) => (done = resolve));
  const sub = await subscriber("res:" + id, (m) => done(JSON.parse(m)));
  let timer;
  try {
    const n = await (await redis()).publish("cmd:" + user, JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
    if (!n) throw new Error("Blender web belum connect. Buka tombol MCP, tekan Start Server.");
    return await Promise.race([reply, new Promise((_, no) => {
      timer = setTimeout(() => no(new Error("Blender tidak membalas (tab mungkin tertidur).")), 20000);
    })]);
  } finally {
    clearTimeout(timer);
    await sub.quit();
  }
}

function parse(req) {
  const u = new URL(req.url, "http://x");
  const [, route, token] = u.pathname.split("/");
  return { route: u.searchParams.get("route") || route, token: u.searchParams.get("token") || token };
}
// Link dari app = 32 karakter hex acak per pengguna. MCP_TOKEN (opsional) tetap boleh dipakai.
const allowed = (token) =>
  /^[a-f0-9]{32}$/.test(token || "") || (!!process.env.MCP_TOKEN && token === process.env.MCP_TOKEN);

const server = http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body && JSON.stringify(body));
  };
  const { route, token } = parse(req);
  if (!allowed(token) || route !== "mcp") return send(404);
  if (req.method !== "POST") return send(405);
  let msg;
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    msg = JSON.parse(raw);
  } catch { return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }

  const { id, method, params = {} } = msg;
  if (id === undefined) return send(202);
  const ok = (result) => send(200, { jsonrpc: "2.0", id, result });
  const fail = (code, message) => send(200, { jsonrpc: "2.0", id, error: { code, message } });

  if (method === "initialize") return ok({ protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "blendermcp", version: "1.1.0" } });
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method !== "tools/call") return fail(-32601, "Method not found");
  if (!TOOLS.some((t) => t.name === params.name)) return fail(-32602, "Tool tidak dikenal");
  try {
    const args = params.arguments || {};
    const def = DEFS.find((d) => "blender_" + d[0] === params.name);
    const r = def
      ? await call(token, "blender.run_js", { code: def[3] === null ? args.code : `const a = ${JSON.stringify(args)};\n${def[3]}` })
      : await call(token, "blender.screenshot", {});
    if (r.result?.image) return ok({ content: [{ type: "image", data: r.result.image, mimeType: "image/jpeg" }] });
    return ok({ content: [{ type: "text", text: slim(r.result ?? r.error) ?? "ok" }], isError: !!r.error });
  } catch (e) {
    return ok({ content: [{ type: "text", text: e.message }], isError: true });
  }
});

const wss = new WebSocketServer({ server, verifyClient: ({ req }) => {
  const { route, token } = parse(req);
  return route === "ws" && allowed(token);
} });

wss.on("connection", async (ws, req) => {
  const { token } = parse(req);
  const channel = "cmd:" + token;   // tiap ID punya jalur sendiri, jadi tidak tercampur antar pengguna
  const me = randomUUID();
  ws.on("message", async (data) => {
    try {
      const msg = JSON.parse(data);
      await (await redis()).publish("res:" + msg.id, data.toString());
    } catch (e) { console.error(e.message); }
  });
  const ping = setInterval(() => ws.ping(), 30000);
  let sub;
  ws.on("close", () => { clearInterval(ping); sub?.quit(); });
  try {
    await (await redis()).publish(channel, JSON.stringify({ kick: me }));
    sub = await subscriber(channel, (m) => {
      const msg = JSON.parse(m);
      if (msg.kick) { if (msg.kick !== me) ws.close(4000, "diganti"); }
      else ws.send(m);
    });
    if (ws.readyState > 1) sub.quit();
  } catch (e) { console.error(e.message); ws.close(1011, "redis gagal"); }
});

export default server;
