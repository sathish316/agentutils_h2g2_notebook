# Overview

Hitchhiker's guide to the galaxy is a dynamic notebook that can build a structured guide to learn about any topic.

Every notebook is a structured guide to learn about a topic. Every notebook contains:
1. Table of contents - outline of the notebook, which is living and constantly evolving.
2. Chapters - notes about specific topics, informational, visual (mermaid diagrams, svg diagrams, html visualizations etc), hands-on explorations and deep dives about a specific topic
3. References - list of references to the sources of information.

The first chapter is created based on the initial user questions about a topic. The first request generates only the table of contents, the first chapter, and the references used by that chapter, never multiple chapters in one go. The initial table of contents is an ideal learning plan: besides the first chapter it lists planned chapters, shown greyed out as pending. Based on what the user asks at the end of each chapter, the table of contents is revised (planned chapters added, edited, reordered or dropped), and each chapter or topic is generated one at a time, when the reader asks for it.
After a chapter is read by a user, they can track read/unread topics in a checkbox per topic using Browser memory.
Every chapter comes with a textbox that allows the user to ask further questions and get new chapters or topics generated per topic.

H2G2 dynamic notebooks come with a set of foundational tools to use markdown, markdown to html viewers, mermaid diagram, svg diagrams, html visualizations and other tools to create dynamic and interactive notebooks.

The first chapter of the notebook is created by opening this repo in your agent and asking it to create a notebook about a specific topic.

The notebooks are hosted as a web service (http://host:port/notebooks/{name}/index.html) and have ACP (agent client protocol) based connection to available ACP based agents. Supported ACP based agents are: Rovo, Codex, Pi, Fx etc. The notebook comes with a settings page where the user can select the ACP based agent they would like to use to create subsequent chapters. The ACP based agent is initialized in the repo root (so it reads AGENTS.md for instructions on using the notebook and the framework), and each request tells it which notebook to update. It is provided with a set of tools to create further chapters. When a user asks for a new chapter, a base prompt appended with user request is sent to the ACP based agent to generate the next chapter. The ACP agent will create a chapter, add the chapter in the right place in table of contents, and update references list with the references used in a set of reference categories.

The agent that generates the first chapter and ACP agent that generates subsequent chapters use the following tools and resources:
1. Internet access for general topics
2. Confluence for org specific topics
3. Teamwork graph CLI for org specific topics

If the agent is unsure whether the topic is general or org specific, it can ask the user. The primary agent is responsible for passing this general or org specific metadata to the ACP agent for subsequent chapters.

# Launchpad

H2G2 shows up as a card in the shared AgentApps Launchpad, the one home page for
apps from every repo that embeds the AgentApps framework v2 (agentapps_finance,
agentapps_personal, app-donelist, Instinctual, ...). One Launchpad runs per user,
at http://127.0.0.1:2777. Start it from a repo that has the framework's server
packages installed (any of the AgentApps repos after `npm install`):

```bash
framework/bundled_apps/launchpad/scripts/launchpad.sh start    # in agentapps_finance, app-donelist, ...
agentapps_framework/bundled_apps/launchpad/scripts/launchpad.sh status   # from here
```

`app.yml` in this repo says where H2G2 shows up (name, category, icon).
When `npm start` has the server listening, it registers itself with its port and
pid, so the card shows it running, Open goes to the notebooks and Stop ends the
server; Start runs `npm start`. When Launchpad is not running the server prints a
warning and keeps going, and H2G2 shows up when Launchpad starts, as running if the server still is. `npm run dummy`
registers its own card, "H2G2 (dummy)". `LAUNCHPAD_REGISTER=0` skips it. To register without starting the server, run `agentapps_framework/register.sh .` from the repo root.
Details in `agentapps_framework/bundled_apps/launchpad/README.md`.

# Test locally with dummy data

```bash
npm install
npm run dummy          # http://127.0.0.1:14242  (scripts/dummy.sh; PORT to change)
scripts/dummy.sh reset # start over from dummy-data/ next time
```

This serves fake notebooks from `dummy-data/notebooks` (copied to `.dummy/notebooks`, gitignored): **Brewing tea**
(one written chapter, three planned, tags, references), **Sourdough starter** in the *Hobbies* folder, and an archived
**Kitchen chemistry**. Settings go to `.dummy/h2g2/settings.json`, so your real `notebooks/` and `.h2g2/` are untouched.

The default agent is **Dummy (offline)**, the AgentApps framework's scripted ACP agent: no network or sign-in. On the
*Tea basics* chapter, **Just answer** gets a canned reply and **Add topic** really edits the chapter (adds *Choosing a
teapot*), so the agent drawer, file writes and live reload can be checked end to end. Its replies are in
`dummy-data/dummy-agent.json`. `npm test` also validates the dummy notebooks.
