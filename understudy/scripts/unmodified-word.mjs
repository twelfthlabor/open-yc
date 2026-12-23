// An agent step written for real Microsoft Graph: plain Client.init with an auth provider, no
// simulator settings. Under `understudy exec` its https://graph.microsoft.com calls reach the Word simulator.
import { Client } from "@microsoft/microsoft-graph-client";
import { Document, HeadingLevel, Packer, Paragraph } from "docx";

const graph = Client.init({ authProvider: (done) => done(null, process.env.GRAPH_TOKEN ?? "token-from-msal") });
const doc = new Document({ sections: [{ children: [new Paragraph({ text: "Weekly ops note", heading: HeadingLevel.HEADING_1 }), new Paragraph({ text: "Refunded order 1042 after a double charge." })] }] });
const item = await graph
  .api("/me/drive/root:/Reports/Weekly ops note.docx:/content")
  .header("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
  .put(await Packer.toBuffer(doc));
const hits = await graph.api("/me/drive/root/search(q='double charge')").get();
console.log(JSON.stringify({ name: item.name, hits: hits.value.map((i) => i.name) }));
