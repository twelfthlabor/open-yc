// A Drive upload written against the real service, with no rootUrl at all. Under `understudy exec`
// it must land on the simulator, including the media upload that googleapis-common would otherwise
// send to www.googleapis.com even when a client-wide rootUrl is set.
import { drive } from "@googleapis/drive";
import { gmail } from "@googleapis/gmail";
import { OAuth2Client } from "google-auth-library";

const auth = new OAuth2Client();
auth.setCredentials({ access_token: "ya29.unchanged-code" });
const d = drive({ version: "v3", auth });
const made = await d.files.create({ requestBody: { name: "upload-check.txt" }, media: { mimeType: "text/plain", body: "uploaded through the proxy" }, fields: "id,name,size" });
const back = await d.files.get({ fileId: made.data.id, alt: "media" }, { responseType: "text" });
const profile = await gmail({ version: "v1", auth }).users.getProfile({ userId: "me" });
console.log(JSON.stringify({ name: made.data.name, size: made.data.size, content: back.data, mailbox: profile.data.emailAddress }));
