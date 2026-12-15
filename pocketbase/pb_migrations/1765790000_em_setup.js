/// <reference path="../pb_data/types.d.ts" />
// ตั้งค่าฐานข้อมูลของแอป EM Customer Service บน PocketBase v0.40.x
// วางไฟล์นี้ในโฟลเดอร์ pb_migrations ข้าง pocketbase แล้วรีสตาร์ต PocketBase ระบบจะรันให้ครั้งเดียว
// - users: เพิ่มช่อง name, level (none / interact / admin) และกฎสิทธิ์
// - em_docs: ข้อมูลทั้งหมดของแอป (path ไม่ซ้ำ, coll, data เป็น JSON)
// - counters: ตัวนับเลขเคส
migrate((app) => {
  const OK = '@request.auth.level = "interact" || @request.auth.level = "admin"';

  const users = app.findCollectionByNameOrId("users");
  if (!users.fields.getByName("name")) users.fields.add(new TextField({ name: "name", max: 100 }));
  if (!users.fields.getByName("level")) users.fields.add(new SelectField({ name: "level", values: ["none", "interact", "admin"], maxSelect: 1 }));
  users.listRule = '@request.auth.id != ""';
  users.viewRule = '@request.auth.id != ""';
  users.createRule = '@request.body.level:isset = false || @request.body.level = "none"';
  users.updateRule = '(id = @request.auth.id && @request.body.level:isset = false) || @request.auth.level = "admin"';
  users.deleteRule = null;
  app.save(users);

  let docs = null; try { docs = app.findCollectionByNameOrId("em_docs"); } catch (e) { docs = null; }
  if (!docs) {
    app.save(new Collection({
      type: "base", name: "em_docs",
      listRule: OK, viewRule: OK, createRule: OK, updateRule: OK, deleteRule: OK,
      fields: [
        { name: "path", type: "text", required: true, max: 500 },
        { name: "coll", type: "text", max: 100 },
        { name: "data", type: "json", maxSize: 10000000 },
        { name: "created", type: "autodate", onCreate: true, onUpdate: false },
        { name: "updated", type: "autodate", onCreate: true, onUpdate: true }
      ],
      indexes: [
        "CREATE UNIQUE INDEX idx_em_docs_path ON em_docs (path)",
        "CREATE INDEX idx_em_docs_coll ON em_docs (coll)"
      ]
    }));
  }

  let ctr = null; try { ctr = app.findCollectionByNameOrId("counters"); } catch (e) { ctr = null; }
  if (!ctr) {
    app.save(new Collection({
      type: "base", name: "counters",
      listRule: OK, viewRule: OK, createRule: OK, updateRule: OK, deleteRule: null,
      fields: [
        { name: "key", type: "text", required: true, max: 200 },
        { name: "n", type: "number", onlyInt: true }
      ],
      indexes: ["CREATE UNIQUE INDEX idx_counters_key ON counters (key)"]
    }));
  }
}, (app) => {
  // ไม่ลบอะไรเมื่อย้อน migration เพื่อไม่ให้ข้อมูลหาย
});
