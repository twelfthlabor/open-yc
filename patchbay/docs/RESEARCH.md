# What Pomerado ships

Read on 2026-12-21 and 2026-12-22. These are the company's own statements, paraphrased. None was tested.

Sources
- S1: https://www.ycombinator.com/companies/pomerado
- S2: https://www.pomerado.ai
- S3: https://docs.pomerado.ai (the guides on building, authentication, integration MCPs, jobs, and plans and limits)
- S4: https://github.com/Pomerado/pomerado (MIT, needs an OpenAI key)

| What it does | Source |
|---|---|
| Turns a website without an API into an API and an MCP server for agents | S1, S2 |
| You describe the task in a prompt, and a model explores the site to build it | S3 |
| Each integration gets an MCP server and REST endpoints with an OpenAPI 3.1 description | S3 |
| Each tool is marked read, write or ask | S3 |
| Runs the example input once to check a new tool | S3 |
| Saved logins, including two-factor codes | S3 |
| Repairs a tool with a model when a run fails | S3 |
| Refuses banks, government sites and link shorteners | S3 |
| Says it is faster and cheaper than agents that drive a browser. Its pages give different figures | S2, S3 |
| Free for 100 calls a day, $50 a month for 1,000 a day, custom plans above | S3 |

## What we do differently

Pomerado starts from a prompt and a model. patchbay starts from a recording of you doing the task, which
already contains the right requests and a real example of the answer. That removes the model, the key, the
hosting and the bill, and the recording never leaves your computer. The cost is that you must do the task
once yourself, and again when the site changes.
