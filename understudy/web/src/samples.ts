// One request per simulator that works in its starting scenario, to fill in the "Send a request" box.
export interface Sample {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

const json = { "content-type": "application/json" };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const graphql = (query: string) => JSON.stringify({ query }, null, 2);

export const SAMPLES: Record<string, Sample> = {
  stripe: { method: "POST", path: "/v1/customers", headers: { ...bearer("sk_test_dashboard"), "content-type": "application/x-www-form-urlencoded" }, body: "name=Dana Reyes&email=dana@example.com" },
  slack: { method: "POST", path: "/api/chat.postMessage", headers: { ...bearer("xoxb-dashboard"), ...json }, body: '{ "channel": "#deploys", "text": "Hello from the dashboard" }' },
  github: { method: "POST", path: "/repos/acme/widgets/issues", headers: { ...bearer("ghp_dashboard"), ...json }, body: '{ "title": "The kettle leaks", "body": "From the lid." }' },
  resend: { method: "POST", path: "/emails", headers: { ...bearer("re_dashboard"), ...json }, body: '{ "from": "onboarding@resend.dev", "to": "delivered@resend.dev", "subject": "Hello", "text": "First one." }' },
  notion: { method: "GET", path: "/v1/users", headers: { ...bearer("ntn_dashboard"), "notion-version": "2026-03-11" } },
  airtable: { method: "GET", path: "/v0/meta/bases", headers: bearer("pat_dashboard") },
  anthropic: { method: "GET", path: "/v1/models", headers: { "x-api-key": "sk-ant-dashboard", "anthropic-version": "2023-06-01" } },
  linear: { method: "POST", path: "/graphql", headers: { authorization: "lin_api_dashboard", ...json }, body: graphql("{ issues { nodes { identifier title } } }") },
  posthog: { method: "GET", path: "/api/projects/@current/feature_flags", headers: bearer("phx_dashboard") },
  s3: { method: "GET", path: "/", headers: { authorization: "AWS4-HMAC-SHA256 Credential=AKIADASHBOARD/20260101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=0" } },
  gmail: { method: "GET", path: "/gmail/v1/users/me/messages", headers: bearer("dashboard") },
  drive: { method: "GET", path: "/drive/v3/files", headers: bearer("dashboard") },
  jira: { method: "GET", path: "/rest/api/3/project/search", headers: bearer("dashboard") },
  clerk: { method: "GET", path: "/v1/users", headers: bearer("sk_test_dashboard") },
  dropbox: { method: "POST", path: "/2/files/list_folder", headers: { ...bearer("dashboard"), ...json }, body: '{ "path": "" }' },
  paypal: { method: "POST", path: "/v1/oauth2/token", headers: { authorization: `Basic ${btoa("client:secret")}`, "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" },
  lob: { method: "GET", path: "/v1/addresses", headers: { authorization: `Basic ${btoa("test_dashboard:")}` } },
  okta: { method: "GET", path: "/api/v1/users", headers: { authorization: "SSWS dashboard" } },
  shopify: { method: "POST", path: "/admin/api/2026-10/graphql.json", headers: { "x-shopify-access-token": "shpat_dashboard", ...json }, body: graphql("{ products(first: 5) { nodes { title } } }") },
  quickbooks: { method: "GET", path: "/v3/company/9341453050298546/companyinfo/9341453050298546", headers: bearer("dashboard") },
  word: { method: "GET", path: "/v1.0/me/drive/root/children", headers: bearer("dashboard") },
};
