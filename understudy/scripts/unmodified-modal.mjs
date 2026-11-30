// An agent step written for real Modal, with no simulator settings in the code.
// Under `understudy exec` it reaches the Modal simulator (MODAL_SERVER_URL is set for it).
import { ModalClient } from "modal";

const modal = new ModalClient();
const classify = await modal.functions.fromName("harbor-ml", "classify_ticket");
const { label } = await classify.remote(["The charge appeared twice, I want a refund"]);
const jobs = await modal.queues.fromName("jobs");
await jobs.put({ ticket: 1042, label });
console.log(JSON.stringify({ label, queued: await jobs.len() }));
modal.close();
