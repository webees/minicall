import { locale } from "../shared/i18n.js";
import { computed, shallowRef } from "vue";
import { generateDevice } from "./device.js";

export const me = shallowRef(null);
export const calls = shallowRef([]);
const people = shallowRef([]);
const byNumber = computed(() => new Map(people.value.map(item => [item.number, item])));
let compareNames;
export const contacts = computed(() => {
  if (people.value.length < 2) return people.value;
  compareNames ||= new Intl.Collator(locale).compare;
  return people.value.slice().sort((left, right) => compareNames(left.name, right.name));
});

export function nameOf(person) {
  const contact = byNumber.value.get(person?.number);
  if (contact?.fingerprint && person.fingerprint && contact.fingerprint !== person.fingerprint) return;
  return contact?.name;
}

export const knownFingerprint = number => byNumber.value.get(number)?.fingerprint ||
  calls.value.find(item => item.number === number && item.verified && item.fingerprint)?.fingerprint;
const stores = ["identity", "contacts", "calls", "settings"];
let db, channel;

function run(names, work, mode = "readwrite") {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    tx.onabort = () => reject(tx.error || new Error("本机数据冲突"));
    const result = work(tx.objectStore(names[0]), tx);
    tx.oncomplete = () => resolve(result?.result);
  });
}

async function refresh(names) {
  let entries, history;
  const device = await run(names, (_, tx) => {
    if (names.includes("contacts")) entries = tx.objectStore("contacts").getAll();
    if (names.includes("calls")) history = tx.objectStore("calls").getAll();
    if (names.includes("identity")) return tx.objectStore("identity").get("me");
  }, "readonly");
  if (entries) {
    for (const person of entries.result) {
      if (person.fingerprint === person.number) person.fingerprint = "";
    }
    people.value = entries.result;
  }
  if (history) calls.value = history.result.sort((left, right) => right.start - left.start || right.id - left.id);
  return device;
}

export async function initBook() {
  db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("mimiim", 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("identity");
      database.createObjectStore("settings");
      database.createObjectStore("contacts", { keyPath: "fingerprint" }).createIndex("number", "number", { unique: true });
      database.createObjectStore("calls", { keyPath: "id", autoIncrement: true }).createIndex("start", "start");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  channel = new BroadcastChannel("mimiim");
  channel.onmessage = ({ data }) => {
    if (data === "reset") return location.reload();
    return refresh(data === "calls" || data === "contacts" ? [data] : ["contacts", "calls"]);
  };
  let device = await refresh(["identity", "contacts", "calls"]);
  if (!device) {
    const candidate = await generateDevice();
    await run(["identity"], store => {
      const query = store.get("me");
      query.onsuccess = () => {
        device = query.result || candidate;
        if (!query.result) store.add(candidate, "me");
      };
    });
  }
  me.value = device;
}

async function change(name, work) {
  await run([name, "identity"], (store, tx) => {
    const check = tx.objectStore("identity").get("me");
    check.onsuccess = () => {
      if (check.result?.fingerprint !== me.value.fingerprint) return tx.abort();
      work(store, tx);
    };
  });
  channel.postMessage(name);
  await refresh([name]);
}

export function saveContact({ number, fingerprint, name }, edit) {
  return change("contacts", (store, tx) => {
    const query = store.index("number").get(number);
    query.onsuccess = () => {
      const existing = query.result;
      if (edit) {
        if (!existing) return tx.abort();
        store.put({ ...existing, name });
      } else {
        store.add({ number, fingerprint: fingerprint || number, name });
      }
    };
  });
}

export async function bindContact({ number, fingerprint }) {
  if (byNumber.value.get(number)?.fingerprint !== "") return;
  await change("contacts", (store, tx) => {
    const query = store.index("number").get(number);
    query.onsuccess = () => {
      const item = query.result;
      if (!item || item.fingerprint === fingerprint) return;
      if (item.fingerprint !== number) return tx.abort();
      store.delete(number);
      store.add({ ...item, fingerprint });
    };
  });
}

export const removeContact = number => change("contacts", store => {
  const query = store.index("number").getKey(number);
  query.onsuccess = () => { if (query.result) store.delete(query.result); };
});
export const remove = (name, id) => change(name, store => id == null ? store.clear() : store.delete(id));
export const record = entry => change("calls", store => {
  store.add(entry);
  const cursor = store.index("start").openCursor(null, "prev");
  let advanced = false;
  cursor.onsuccess = () => {
    const row = cursor.result;
    if (!row) return;
    if (!advanced) { advanced = true; row.advance(200); }
    else { row.delete(); row.continue(); }
  };
});

export async function resetDevice(all) {
  const names = all ? stores : ["identity"];
  await run(names, (store, tx) => { for (const name of names) tx.objectStore(name).clear(); });
  channel.postMessage("reset");
  location.reload();
}
