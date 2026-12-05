import { createHash, randomBytes } from "node:crypto";
import { CONNECTORS, connectorForTool, KEY_SERVICES, summarizeTool, toolDefinition, toolFor } from "./index.js";

export { KEY_SERVICES };

/**
 * Connectors that need nothing but a key or an app registered by the owner: a person
 * pastes what the service gives them, Cora checks it against the service itself, and
 * the value goes into the vault where authorised agents take it by name.
 */

export class KeyConnectorError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const clean = (value, max = 400) => String(value ?? "").trim().slice(0, max);

/** The module's `multi` settings when a service holds several connections (Linear workspaces, Asana accounts), else null. */
const multiOf = (service) => CONNECTORS.find((item) => item.id === service)?.multi || null;
/** Whether two connections of a multi service reach the same workspace or account: the stable id when both have it, else the name. */
const sameIdentity = (multi, a, b) => {
  const [id, name] = multi.identity;
  return a[id] && b[id] ? a[id] === b[id] : String(a[name] || "").toLowerCase() === String(b[name] || "").toLowerCase();
};

export class KeyConnectors {
  constructor({ store, vault = null, google = null, log = () => {}, linearApi = "https://api.linear.app/graphql", asanaApi = "https://app.asana.com/api/1.0", canvaApi = "https://api.canva.com/rest/v1", lovableApi = "https://mcp.lovable.dev/", firecrawlApi = "https://mcp.firecrawl.dev/v2/mcp", firecrawlOAuthApi = "", firecrawlRestApi = "https://api.firecrawl.dev/v2", earendilApi = "https://earendil.studio/api/mcp", higgsfieldApi = "https://mcp.higgsfield.ai/mcp", juiceApi = "https://api.tryjuice.ai/mcp", monidApi = "https://mcp.monid.ai/v1", ubercalApi = "https://ubercal.fluxkit.dev/mcp", graphApi = "https://graph.microsoft.com/v1.0", broker = "", space = "", oauthUrls = {}, fetch: fetchImpl = fetch }) {
    Object.assign(this, { store, vault, google, log, linearApi, asanaApi, canvaApi, lovableApi, firecrawlApi, firecrawlOAuthApi, firecrawlRestApi, earendilApi, higgsfieldApi, juiceApi, monidApi, ubercalApi, graphApi, broker: String(broker || "").replace(/\/$/, ""), space, oauthUrls, fetch: fetchImpl });
    // OAuth authorisations under way: nonce → who started it, the PKCE verifier and where Google-style callbacks return.
    this.pending = new Map();
    // Access tokens renewed from a stored refresh token, until they expire.
    this.access = new Map();
    this.refreshing = new Map();
    this.writeQueue = Promise.resolve();
  }

  api() { return { linear: this.linearApi, asana: this.asanaApi, canva: this.canvaApi, lovable: this.lovableApi, firecrawl: this.firecrawlApi, firecrawlOAuth: this.firecrawlOAuthApi, firecrawlRest: this.firecrawlRestApi, earendil: this.earendilApi, higgsfield: this.higgsfieldApi, juice: this.juiceApi, monid: this.monidApi, ubercal: this.ubercalApi, graph: this.graphApi }; }

  /** A module's OAuth endpoints, which a test may point elsewhere. */
  oauthOf(service) {
    const connector = CONNECTORS.find((item) => item.id === service);
    return connector?.oauth ? { ...connector.oauth, ...(this.oauthUrls[service] || {}) } : null;
  }

  records() { return this.store.value("keyConnectors", []); }
  save(records) { this.store.setValue("keyConnectors", records); }
  record(service) { return this.records().find((item) => item.service === service && !item.disconnected) || null; }

  serialWrite(run) {
    const next = this.writeQueue.then(run);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  connections(service) { return this.records().filter((item) => item.service === service && !item.disconnected && item.status === "connected"); }

  appReady(service, record) { return record?.mode === "oauth" && (record.appSecrets || KEY_SERVICES[service].appSecrets).every((name) => Boolean(this.store.vaultSecret(name))); }

  /** What one connection of a multi service is called for agents: the workspace or the account. */
  connectionLabel(service, record) { return String(record?.[multiOf(service).param] || record?.workspace || record?.account || record?.id || ""); }

  tokenName(connector, record) { return record?.secretName || connector.secret; }

  selectedRecord(service, connectionId = "") {
    const records = this.records().filter((item) => item.service === service && !item.disconnected);
    if (connectionId) {
      const record = records.find((item) => item.id === connectionId);
      if (!record) throw new KeyConnectorError("Collegamento non trovato.", 404);
      return record;
    }
    if (multiOf(service) && records.length > 1) throw new KeyConnectorError(`Scegli il collegamento ${KEY_SERVICES[service].name}.`);
    return records.find((item) => item.status === "connected") || records[0] || null;
  }

  async connectMulti(service, input, user, connectionId = "") {
    const meta = KEY_SERVICES[service], multi = multiOf(service);
    if (this.oauthOf(service)?.broker) throw new KeyConnectorError(`Collega ${meta.name} con il tuo account.`);
    // A connection saved before ids existed gets one now, so the panel can address it beside the new one.
    if (this.records().some((item) => item.service === service && !item.id)) this.save(this.records().map((item) => item.service === service && !item.id ? { ...item, id: `kc_${randomBytes(6).toString("hex")}` } : item));
    const previous = connectionId ? this.selectedRecord(service, connectionId) : null;
    if (previous?.status === "revocation_pending") throw new KeyConnectorError("Completa la revoca prima di collegare di nuovo il servizio.", 409);
    const id = previous?.id || `kc_${randomBytes(6).toString("hex")}`;
    const existing = this.records().filter((item) => item.service === service && !item.disconnected);
    const secretName = previous ? this.tokenName(meta, previous) : existing.some((item) => this.tokenName(meta, item) === meta.secret) ? `${meta.secret}_${id.slice(3).toUpperCase()}` : meta.secret;
    if (input.mode === "oauth") {
      const app = this.appInput(input, service);
      this.vaultReady();
      if (previous?.status === "connected" && previous.mode !== "oauth") throw new KeyConnectorError(`Scollega questo ${multi.noun} prima di cambiare il tipo di accesso.`, 409);
      if (previous?.status === "connected" && this.appCredentials(service, previous).clientId !== app.clientId) throw new KeyConnectorError(`Scollega questo ${multi.noun} prima di cambiare app ${meta.name}.`, 409);
      const appSecrets = previous?.appSecrets || (!existing.some((item) => (item.appSecrets || (item.mode === "oauth" ? meta.appSecrets : [])).includes(meta.appSecrets[0])) ? meta.appSecrets : meta.appSecrets.map((name) => `${name}_${id.slice(3).toUpperCase()}`));
      for (const [index, value] of [app.clientId, app.clientSecret].entries()) await this.vault.put({ name: appSecrets[index], value, description: `Connettore ${meta.name} · app OAuth del collegamento`, agents: [], by: this.by(user) });
      const next = { ...previous, id, service, secretName, appSecrets, appVersion: randomBytes(8).toString("hex"), agents: previous?.agents || [], status: previous?.status === "connected" ? "connected" : "app", mode: "oauth", workspace: previous?.workspace || "", workspaceHint: clean(input.workspace, 80) || previous?.workspaceHint || "", account: previous?.account || "", connectedBy: user.id, connectedAt: previous?.connectedAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
      this.save([...this.records().filter((item) => item.id !== id), next]);
      return next;
    }
    const token = clean(input.token, 4000);
    if (previous?.mode === "oauth") throw new KeyConnectorError(`Scollega questo ${multi.noun} prima di cambiare il tipo di accesso.`, 409);
    let checked;
    if (service === "linear") {
      const workspace = clean(input.workspace, 80);
      if (!workspace) throw new KeyConnectorError("Scrivi il workspace di Linear, quello che compare nell'indirizzo linear.app/<workspace>.");
      if (!token) throw new KeyConnectorError("Incolla la chiave API personale di Linear.");
      checked = await this.checkLinear(workspace, token);
    } else {
      if (!token) throw new KeyConnectorError("Incolla il token personale di Asana, oppure scegli di collegarla con un'app.");
      checked = await this.checkAsana(token);
    }
    return this.saveMultiConnection(service, checked, multi.keyMode, token, user, connectionId, { id, secretName });
  }

  async saveMultiConnection(service, checked, mode, value, user, expectedId = "", prepared = {}) {
    const meta = KEY_SERVICES[service], multi = multiOf(service);
    const all = this.records().filter((item) => item.service === service && !item.disconnected);
    const previous = expectedId ? all.find((item) => item.id === expectedId) : null;
    if (expectedId && !previous) throw new KeyConnectorError("Il collegamento è stato rimosso. Riparti da Connettori.", 409);
    if (previous?.status === "connected" && !sameIdentity(multi, previous, checked)) throw new KeyConnectorError(`Hai autorizzato un ${multi.noun} diverso da quello da ricollegare. Crea un nuovo collegamento.`, 409);
    if (previous?.workspaceHint && previous.workspaceHint.toLowerCase() !== checked.workspace.toLowerCase()) throw new KeyConnectorError("Il workspace autorizzato non corrisponde a quello indicato nel collegamento.", 409);
    if (all.some((item) => item.status === "connected" && item.id !== previous?.id && sameIdentity(multi, item, checked))) throw new KeyConnectorError(`Questo ${multi.noun} ${meta.name} è già collegato. Usa la sua scheda per gestirlo.`, 409);
    const id = previous?.id || prepared.id || `kc_${randomBytes(6).toString("hex")}`;
    const secretName = previous ? this.tokenName(meta, previous) : prepared.secretName;
    if (!secretName) throw new KeyConnectorError(`Collegamento ${meta.name} non valido.`, 409);
    const agents = previous?.agents || [];
    const label = this.connectionLabel(service, checked);
    await this.vaultReady().put({ name: secretName, value, description: `Connettore ${meta.name} · ${multi.noun} ${label}`, agents, by: this.by(user) });
    this.access.delete(secretName);
    const next = { ...previous, ...checked, id, service, secretName, agents, status: "connected", mode, connectedBy: user.id, connectedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    this.save([...this.records().filter((item) => item.id !== id), next]);
    this.log({ type: "connector", text: `connettore ${meta.name}: ${multi.noun} ${label} collegato (${user.name})` });
    return next;
  }

  view() {
    const records = this.records();
    return Object.keys(KEY_SERVICES).flatMap((service) => {
      if (multiOf(service)) {
        const active = records.filter((item) => item.service === service && !item.disconnected);
        return (active.length ? active : [{ service, status: "new", mode: multiOf(service).keyMode, agents: [] }]).map((item) => ({ ...item, name: KEY_SERVICES[service].name, appConfigured: this.appReady(service, item) }));
      }
      const record = records.find((item) => item.service === service && !item.disconnected);
      const { remoteTools, ...visible } = record || {};
      return record ? { ...visible, name: KEY_SERVICES[service].name } : { service, name: KEY_SERVICES[service].name, status: "new", agents: [] };
    });
  }

  by(user) { return { kind: "user", id: user.id, name: user.name || "" }; }

  vaultReady() {
    if (!this.vault) throw new KeyConnectorError("La cassaforte dei segreti non è pronta: riprova tra poco.", 409);
    return this.vault;
  }

  secretName(service) { return KEY_SERVICES[service].secret; }

  async request(url, { method = "GET", headers = {}, body } = {}) {
    let response;
    try {
      response = await this.fetch(url, { method, headers: { Accept: "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    } catch {
      throw new KeyConnectorError("Il servizio non risponde. Riprova tra poco.", 502);
    }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok) {
      const rejected = [401, 403].includes(response.status);
      const error = new KeyConnectorError(rejected ? "Il servizio rifiuta questa credenziale: controllala e riprova." : "Il servizio ha rifiutato la richiesta. Riprova tra poco.", rejected ? 400 : 502);
      error.answer = { status: response.status, message: clean(data?.errors?.[0]?.message || data?.error_description || data?.error?.message || data?.message || "", 300) };
      throw error;
    }
    return data;
  }

  async checkLinear(workspace, token) {
    const query = "query { viewer { name email organization { id name urlKey } } }";
    const call = (authorization) => this.request(this.linearApi, { method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" }, body: { query } });
    // A personal API key (lin_api_…) goes bare in the header: Linear answers 400 to one sent as a Bearer token.
    const tries = token.startsWith("lin_api_") ? [token] : [`Bearer ${token}`, token];
    let data, refusal;
    for (const authorization of tries) {
      try { data = await call(authorization); refusal = null; break; }
      catch (error) {
        if (!error.answer) throw error;
        if (!refusal || [401, 403].includes(error.answer.status)) refusal = error.answer;
      }
    }
    if (refusal) {
      const { status, message } = refusal;
      const said = message ? ` Linear risponde: «${message}».` : "";
      throw new KeyConnectorError([401, 403].includes(status)
        ? `Linear non ha riconosciuto la chiave: crea una chiave API personale e incollala di nuovo.${said}`
        : `Linear ha rifiutato la richiesta (HTTP ${status}).${said}`, status < 500 ? 400 : 502);
    }
    const viewer = data?.data?.viewer;
    if (!viewer?.organization?.urlKey) throw new KeyConnectorError("Linear non ha riconosciuto la chiave: crea una chiave API personale e incollala di nuovo.");
    const actual = String(viewer.organization.urlKey);
    if (actual.toLowerCase() !== workspace.toLowerCase()) throw new KeyConnectorError(`Questa chiave appartiene al workspace «${actual}», non a «${workspace}». Controlla il nome del workspace.`);
    return { workspace: actual, ...(viewer.organization.id ? { workspaceId: String(viewer.organization.id) } : {}), account: clean(viewer.name || viewer.email, 120) };
  }

  async checkAsana(token) {
    const me = await this.request(`${this.asanaApi}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
    const workspaces = await this.request(`${this.asanaApi}/workspaces`, { headers: { Authorization: `Bearer ${token}` } });
    const workspace = Array.isArray(workspaces?.data) ? workspaces.data[0] : null;
    if (!me?.data?.name) throw new KeyConnectorError("Asana non ha riconosciuto il token: creane uno nuovo e incollalo di nuovo.");
    return { workspace: clean(workspace?.name || "", 120), workspaceId: clean(workspace?.gid || "", 40), account: clean(me.data.email || me.data.name, 120), ...(me.data.gid ? { accountId: clean(me.data.gid, 40) } : {}) };
  }

  async checkLovable(token) {
    const request = async (url, options) => {
      const answer = await this.call(url, options);
      if (!answer.status) throw new KeyConnectorError("Lovable non risponde. Riprova tra poco.", 502);
      if (answer.status === 401 || answer.status === 403) throw new KeyConnectorError("Lovable non ha riconosciuto la chiave: crea una chiave API con permesso Read & write e incollala di nuovo.");
      return answer;
    };
    try { return await this.oauthOf("lovable").identify({ access: token, request, api: this.api(), mode: "key" }); }
    catch (error) {
      if (error instanceof KeyConnectorError) throw error;
      throw new KeyConnectorError(/401|unauthori[sz]ed/i.test(error.message) ? "Lovable non ha riconosciuto la chiave: crea una chiave API con permesso Read & write e incollala di nuovo." : `Lovable ha rifiutato la chiave: ${clean(error.message, 300)}`);
    }
  }

  appInput(input, service) {
    const clientId = clean(input.clientId, 300), clientSecret = clean(input.clientSecret, 400);
    if (!clientId || !clientSecret) throw new KeyConnectorError(`Per ${KEY_SERVICES[service].name} servono il client ID e il client secret dell'app che crei tu.`);
    return { clientId, clientSecret };
  }

  async connect(service, input = {}, user, connectionId = "") {
    const meta = KEY_SERVICES[service];
    if (!meta) throw new KeyConnectorError("Connettore sconosciuto.", 404);
    if (multiOf(service)) return this.serialWrite(() => this.connectMulti(service, input, user, connectionId));
    const previous = this.record(service);
    if (previous?.status === "revocation_pending") throw new KeyConnectorError("Completa la revoca prima di collegare di nuovo il servizio.", 409);
    const agents = previous?.agents || [];
    const base = { service, agents, connectedBy: user.id, connectedAt: new Date().toISOString() };
    let next;
    if (service === "lovable" && input.mode === "quick") {
      const returned = clean(input.returned, 4000);
      if (!returned) throw new KeyConnectorError("Premi «Apri Lovable», accetta, poi incolla qui l'indirizzo della pagina di arrivo.");
      return this.finishPasted(service, returned, user);
    }
    const module = CONNECTORS.find((item) => item.id === service);
    if (!module.checkKey && (module.oauth?.dynamicRegistration || module.oauth?.broker)) throw new KeyConnectorError(`Collega ${meta.name} con il tuo account.`);
    if (module.checkKey) {
      if (input.mode !== "key") throw new KeyConnectorError("Scegli il collegamento con account o chiave API.");
      const token = clean(input.token, 4000);
      if (!token) throw new KeyConnectorError(`Incolla la chiave API di ${meta.name}.`);
      if (previous?.status === "connected" && previous.mode !== "key") throw new KeyConnectorError(`Scollega ${meta.name} prima di cambiare il tipo di accesso.`, 409);
      this.vaultReady();
      let checked;
      try { checked = await module.checkKey({ token, request: this.call.bind(this), api: this.api() }); }
      catch { throw new KeyConnectorError(`${meta.name} non ha confermato la chiave. Controllala e riprova.`); }
      await this.vault.put({ name: meta.secret, value: token, description: `Connettore ${meta.name} · chiave API`, agents, by: this.by(user) });
      this.access.delete(meta.secret);
      next = { ...base, ...checked, status: "connected", mode: "key" };
    } else if (service === "lovable" && input.mode === "key") {
      const token = clean(input.token, 4000);
      if (!token) throw new KeyConnectorError("Incolla la chiave API del workspace Lovable.");
      if (previous?.status === "connected" && previous.mode !== "key") throw new KeyConnectorError("Scollega Lovable prima di cambiare il tipo di accesso.", 409);
      const checked = await this.checkLovable(token);
      this.vaultReady();
      await this.vault.put({ name: meta.secret, value: token, description: `Connettore Lovable · chiave API${checked.workspace ? ` del workspace ${checked.workspace}` : ""}`, agents, by: this.by(user) });
      this.access.delete(meta.secret);
      next = { ...base, ...this.settled(service, checked, previous), status: "connected", mode: "key" };
    } else if (input.mode === "oauth" && service === "lovable") {
      const app = this.appInput(input, service);
      this.vaultReady();
      await this.vault.put({ name: meta.appSecrets[0], value: app.clientId, description: `Connettore ${meta.name} · client ID dell'app`, agents: [], by: this.by(user) });
      await this.vault.put({ name: meta.appSecrets[1], value: app.clientSecret, description: `Connettore ${meta.name} · client secret dell'app`, agents: [], by: this.by(user) });
      next = { ...base, status: "app", mode: "oauth", workspace: "", account: "" };
    } else if (service === "lovable") {
      throw new KeyConnectorError("Scegli come collegare Lovable: accesso rapido, chiave API o app OAuth.");
    } else {
      if (input.decision === "later") {
        next = { ...base, status: "later", mode: "later", workspace: "", account: "" };
      } else {
        const app = this.appInput(input, service);
        this.vaultReady();
        await this.vault.put({ name: meta.appSecrets[0], value: app.clientId, description: "Connettore Canva · client ID dell'app", agents: [], by: this.by(user) });
        await this.vault.put({ name: meta.appSecrets[1], value: app.clientSecret, description: "Connettore Canva · client secret dell'app", agents: [], by: this.by(user) });
        next = { ...base, status: "app", mode: "oauth", workspace: "", account: "" };
      }
    }
    next.id = previous?.id || `kc_${randomBytes(6).toString("hex")}`;
    next.updatedAt = new Date().toISOString();
    this.save([...this.records().filter((item) => item.service !== service), next]);
    this.log({ type: "connector", text: `connettore ${meta.name}: ${next.status === "connected" ? "collegato" : next.status === "app" ? "app registrata" : "non richiesto"} (${user.name})` });
    return next;
  }

  /** The vault name of the public client Cora registers on its own for quick access. */
  quickClientName(service) { return `${KEY_SERVICES[service].secret}_QUICK_CLIENT_ID`; }

  /** Quick access registers Cora as a public loopback client the first time, then reuses it. */
  async quickClient(service, user, redirectUri = "") {
    const oauth = this.oauthOf(service);
    if (!(oauth?.loopback || redirectUri) || !oauth.register) throw new KeyConnectorError("Questo connettore non ha l'accesso rapido.", 404);
    const name = oauth.dynamicRegistration ? `${KEY_SERVICES[service].secret}_CLIENT_ID` : this.quickClientName(service);
    const stored = this.store.vaultSecret(name);
    if (stored) {
      const value = this.vault.value(stored).toString("utf8");
      if (!oauth.dynamicRegistration) return value;
      const client = JSON.parse(value);
      if (client.redirectUri !== redirectUri) throw new KeyConnectorError("L'indirizzo di ritorno è cambiato: scollega il connettore e riprova.", 409);
      return client.id;
    }
    let response;
    try {
      response = await this.fetch(oauth.register, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ client_name: "Cora", redirect_uris: [redirectUri || oauth.loopback], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: (oauth.scopes || []).join(" ") }), signal: AbortSignal.timeout(20000) });
    } catch { throw new KeyConnectorError(`${KEY_SERVICES[service].name} non risponde. Riprova tra poco.`, 502); }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok || !data?.client_id) throw new KeyConnectorError(`${KEY_SERVICES[service].name} non ha registrato Cora${data?.error_description ? `: ${clean(data.error_description, 300)}` : "."}`, 502);
    await this.vault.put({ name, value: oauth.dynamicRegistration ? JSON.stringify({ id: String(data.client_id), redirectUri }) : String(data.client_id), description: `Connettore ${KEY_SERVICES[service].name} · client pubblico dell'accesso rapido`, agents: [], by: this.by(user) });
    return String(data.client_id);
  }

  appCredentials(service, record = null) {
    if (this.oauthOf(service)?.dynamicRegistration) {
      const stored = this.store.vaultSecret(`${KEY_SERVICES[service].secret}_CLIENT_ID`);
      if (!stored) throw new KeyConnectorError("Collegamento account non avviato. Riparti da Connettori.", 409);
      return { clientId: JSON.parse(this.vault.value(stored).toString("utf8")).id, clientSecret: "" };
    }
    if (record?.mode === "quick") {
      const stored = this.store.vaultSecret(this.quickClientName(service));
      if (!stored) throw new KeyConnectorError("Accesso rapido non registrato: riparti da «Apri Lovable».", 409);
      return { clientId: this.vault.value(stored).toString("utf8"), clientSecret: "" };
    }
    if (multiOf(service) && !record) record = this.selectedRecord(service);
    const [idName, secretName] = record?.appSecrets || KEY_SERVICES[service].appSecrets || [];
    const id = idName && this.store.vaultSecret(idName), secret = secretName && this.store.vaultSecret(secretName);
    if (!id || !secret) throw new KeyConnectorError(`Salva prima client ID e client secret dell'app ${KEY_SERVICES[service].name}.`, 409);
    return { clientId: this.vault.value(id).toString("utf8"), clientSecret: this.vault.value(secret).toString("utf8") };
  }

  /** Starts the owner's OAuth authorisation of a registered app: answers the service's page to open. */
  async beginOAuth(service, user, redirectUri, connectionId = "", mode = "") {
    const oauth = this.oauthOf(service);
    if (!oauth) throw new KeyConnectorError("Questo connettore non ha un'autorizzazione OAuth.", 404);
    if (mode === "quick") return this.beginQuick(service, user);
    if (oauth.broker) return this.beginBroker(service, user, connectionId);
    let record = this.selectedRecord(service, connectionId);
    if (record?.status === "revocation_pending") throw new KeyConnectorError("Completa la revoca prima di collegare di nuovo il servizio.", 409);
    if (oauth.dynamicRegistration) {
      if (!redirectUri) throw new KeyConnectorError("Cora non conosce il suo indirizzo pubblico.", 409);
      if (record?.status === "connected" && record.mode !== "oauth") throw new KeyConnectorError(`Scollega ${KEY_SERVICES[service].name} prima di cambiare il tipo di accesso.`, 409);
      this.vaultReady();
      await this.quickClient(service, user, redirectUri);
      if (!record) {
        record = { id: `kc_${randomBytes(6).toString("hex")}`, service, agents: [], status: "app", mode: "oauth", appSecrets: [`${KEY_SERVICES[service].secret}_CLIENT_ID`], connectedBy: user.id, appVersion: randomBytes(12).toString("hex") };
        this.save([...this.records(), record]);
      }
    }
    if (multiOf(service)) {
      if (!this.appReady(service, record)) throw new KeyConnectorError(`Salva prima l'app ${KEY_SERVICES[service].name}.`, 409);
      if (connectionId && record.mode !== "oauth") throw new KeyConnectorError(`Questo ${multiOf(service).noun} usa una chiave personale.`, 409);
    } else if (!record || !["app", "connected"].includes(record.status) || (record.status === "connected" && record.mode !== "oauth")) throw new KeyConnectorError(`Salva prima l'app ${KEY_SERVICES[service].name}.`, 409);
    if (!redirectUri) throw new KeyConnectorError("Cora non conosce il suo indirizzo pubblico: l'autorizzazione OAuth non può tornare qui.", 409);
    this.vaultReady();
    const { clientId } = this.appCredentials(service, record);
    for (const [key, value] of this.pending) if (value.expires < Date.now()) this.pending.delete(key);
    const nonce = randomBytes(24).toString("base64url"), verifier = randomBytes(48).toString("base64url");
    this.pending.set(nonce, { service, connectionId: record.id, appVersion: record.appVersion, userId: user.id, verifier, redirectUri, expires: Date.now() + 900000 });
    const url = new URL(oauth.authorize);
    url.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: nonce,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      ...(oauth.scopes?.length ? { scope: oauth.scopes.join(oauth.scopeSeparator || " ") } : {}),
      ...(oauth.params || {}),
    });
    return { url: url.href, nonce };
  }

  /** An account connected through Cora's broker on usecora.space, which holds the app's secret: the space keeps the PKCE verifier and the tokens. */
  async beginBroker(service, user, connectionId = "") {
    const oauth = this.oauthOf(service), meta = KEY_SERVICES[service];
    if (!this.broker || !this.space) throw new KeyConnectorError(`${meta.name} si collega dagli spazi di usecora.space: questo Cora non ne ha uno.`, 409);
    this.vaultReady();
    const record = connectionId ? this.selectedRecord(service, connectionId) : null;
    if (record?.status === "revocation_pending") throw new KeyConnectorError("Completa la revoca prima di collegare di nuovo il servizio.", 409);
    for (const [key, value] of this.pending) if (value.expires < Date.now()) this.pending.delete(key);
    const nonce = randomBytes(32).toString("base64url"), verifier = randomBytes(32).toString("base64url");
    this.pending.set(nonce, { service, broker: true, connectionId: record?.id || "", userId: user.id, verifier, expires: Date.now() + 900000 });
    const url = new URL(`${this.broker}/connectors/${oauth.broker}/start`);
    url.search = new URLSearchParams({ space: this.space, nonce, challenge: createHash("sha256").update(verifier).digest("base64url") });
    return { url: url.href, nonce };
  }

  /** One call to the broker: the exchange of a code or the renewal of a token. */
  async brokerCall(service, path, body) {
    const meta = KEY_SERVICES[service];
    let response, data = null;
    try { response = await this.fetch(`${this.broker}/connectors/${this.oauthOf(service).broker}/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) }); }
    catch { throw new KeyConnectorError(`${meta.name} non risponde. Riprova tra poco.`, 502); }
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok || !data?.access_token) throw new KeyConnectorError(`${meta.name} non ha completato il collegamento: riprova da Connettori.`, response.status === 400 ? 400 : 502);
    return data;
  }

  /** The broker sent the owner back: Cora trades the code through it and keeps the account's tokens in the vault. */
  async finishBroker(service, state, code, pending, user) {
    const meta = KEY_SERVICES[service], multi = multiOf(service);
    const data = await this.brokerCall(service, "exchange", { state, code: String(code), verifier: pending.verifier });
    if (!data.refresh_token || !data.grant || !data.subject || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(data.email || "")) throw new KeyConnectorError(`${meta.name} non ha confermato l'account.`, 502);
    const bundle = { access_token: data.access_token, refresh_token: data.refresh_token, grant: data.grant, expires_at: Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000 };
    const checked = { account: String(data.email).toLowerCase(), accountId: String(data.subject), accountName: String(data.name || "").slice(0, 200), workspace: "", scope: String(data.scope || "") };
    return this.serialWrite(() => {
      const existing = this.records().filter((item) => item.service === service && !item.disconnected);
      const previous = pending.connectionId ? existing.find((item) => item.id === pending.connectionId) : existing.find((item) => item.status === "connected" && sameIdentity(multi, item, checked));
      if (pending.connectionId && !previous) throw new KeyConnectorError("Il collegamento è stato rimosso. Riparti da Connettori.", 409);
      const id = previous?.id || `kc_${randomBytes(6).toString("hex")}`;
      const secretName = previous ? this.tokenName(meta, previous) : existing.some((item) => this.tokenName(meta, item) === meta.secret) ? `${meta.secret}_${id.slice(3).toUpperCase()}` : meta.secret;
      return this.saveMultiConnection(service, checked, "oauth", JSON.stringify(bundle), user, previous?.id || "", { id, secretName });
    });
  }

  /** Quick access: the owner accepts on the service, which sends the browser to a loopback address; the owner pastes it back. */
  async beginQuick(service, user) {
    const oauth = this.oauthOf(service);
    this.vaultReady();
    const previous = this.record(service);
    if (previous?.status === "connected" && previous.mode !== "quick") throw new KeyConnectorError(`Scollega ${KEY_SERVICES[service].name} prima di cambiare il tipo di accesso.`, 409);
    const clientId = await this.quickClient(service, user);
    if (!previous) {
      const next = { id: `kc_${randomBytes(6).toString("hex")}`, service, agents: [], status: "quick", mode: "quick", appSecrets: [this.quickClientName(service)], workspace: "", account: "", connectedBy: user.id, connectedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      this.save([...this.records().filter((item) => item.service !== service), next]);
    }
    for (const [key, value] of this.pending) if (value.expires < Date.now()) this.pending.delete(key);
    const nonce = randomBytes(24).toString("base64url"), verifier = randomBytes(48).toString("base64url");
    this.pending.set(nonce, { service, mode: "quick", userId: user.id, verifier, redirectUri: oauth.loopback, expires: Date.now() + 900000 });
    const url = new URL(oauth.authorize);
    url.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: oauth.loopback, state: nonce,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      ...(oauth.scopes?.length ? { scope: oauth.scopes.join(oauth.scopeSeparator || " ") } : {}),
      ...(oauth.params || {}),
    });
    return { url: url.href, nonce };
  }

  /** The owner pasted the loopback address the service sent the browser to: Cora finishes the authorisation with its code. */
  async finishPasted(service, returned, user) {
    let url;
    try { url = new URL(returned.trim()); } catch { throw new KeyConnectorError("Incolla l'indirizzo intero, quello che inizia con http://127.0.0.1."); }
    const expected = new URL(this.oauthOf(service).loopback);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) throw new KeyConnectorError("Questo non è l'indirizzo di arrivo di Lovable: deve iniziare con http://127.0.0.1.");
    const state = url.searchParams.get("state") || "";
    const pending = this.pending.get(state);
    if (!pending || pending.mode !== "quick" || pending.userId !== user.id) throw new KeyConnectorError("Autorizzazione scaduta o avviata da un'altra persona. Premi di nuovo «Apri Lovable».");
    return this.finishOAuth(service, Object.fromEntries(url.searchParams), state);
  }

  /** A form body carrying the client's own authentication, as the token and revocation endpoints want it. */
  clientForm(service, params, record = null) {
    const oauth = this.oauthOf(service);
    const { clientId, clientSecret } = this.appCredentials(service, record);
    const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
    const form = new URLSearchParams(params);
    if (!clientSecret) form.set("client_id", clientId);
    else if (oauth.clientAuth === "basic") headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    else { form.set("client_id", clientId); form.set("client_secret", clientSecret); }
    return { headers, form };
  }

  /** Calls a token endpoint with a form body, the way OAuth wants it. */
  async tokenCall(service, params, record = null) {
    const oauth = this.oauthOf(service);
    const { headers, form } = this.clientForm(service, { ...params, ...(oauth.tokenParams || {}) }, record);
    let response;
    try { response = await this.fetch(oauth.token, { method: "POST", headers, body: form.toString(), signal: AbortSignal.timeout(20000) }); }
    catch { throw new KeyConnectorError(`${KEY_SERVICES[service].name} non risponde. Riprova tra poco.`, 502); }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok || !data?.access_token) throw new KeyConnectorError(`${KEY_SERVICES[service].name} non ha concesso l'autorizzazione: riprova da Connettori.`, response.status === 400 || response.status === 401 ? 400 : 502);
    return data;
  }

  bundle(previous, data) {
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token || previous?.refresh_token || "",
      expires_at: Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000,
    };
  }

  /** The service sent the owner back with a code: Cora trades it for tokens and stores them in the vault. */
  async finishOAuth(service, { state, code, error }, nonce) {
    const brokered = Boolean(this.oauthOf(service)?.broker);
    let key = String(state || "");
    if (brokered) { try { key = String(JSON.parse(Buffer.from(key.split(".")[1] || "", "base64url").toString("utf8")).nonce || ""); } catch { key = ""; } }
    const pending = key && this.pending.get(key);
    if (!pending || pending.service !== service || pending.expires < Date.now() || key !== nonce || Boolean(pending.broker) !== brokered) throw new KeyConnectorError("Autorizzazione scaduta. Riprova da Connettori.");
    this.pending.delete(key);
    const user = this.store.panelUser(pending.userId);
    if (!user || user.blocked) throw new KeyConnectorError("Accesso non autorizzato.", 403);
    if (error || !code) throw new KeyConnectorError("Autorizzazione annullata.");
    this.vaultReady();
    if (brokered) return this.finishBroker(service, String(state), code, pending, user);
    const source = multiOf(service) || this.oauthOf(service)?.dynamicRegistration ? this.selectedRecord(service, pending.connectionId) : pending.mode === "quick" ? { mode: "quick" } : null;
    if (this.oauthOf(service)?.dynamicRegistration && (!source || source.id !== pending.connectionId)) throw new KeyConnectorError("Collegamento annullato. Riparti da Connettori.", 409);
    if (source && source.appVersion !== pending.appVersion) throw new KeyConnectorError("L'app è cambiata durante l'autorizzazione. Riparti dal collegamento.", 409);
    const data = await this.tokenCall(service, { grant_type: "authorization_code", code: String(code), redirect_uri: pending.redirectUri, code_verifier: pending.verifier }, source);
    const bundle = this.bundle(null, data);
    const request = async (url, options) => {
      const answer = await this.call(url, options);
      if (answer.status < 200 || answer.status >= 300) throw new KeyConnectorError(`${KEY_SERVICES[service].name} non ha confermato l'account.`, 502);
      return answer;
    };
    const checked = await this.oauthOf(service).identify({ access: bundle.access_token, request, api: this.api(), tokenData: data });
    if (multiOf(service)) return this.serialWrite(() => {
      const current = this.selectedRecord(service, pending.connectionId);
      if (current.appVersion !== pending.appVersion) throw new KeyConnectorError("L'app è cambiata durante l'autorizzazione. Riparti dal collegamento.", 409);
      return this.saveMultiConnection(service, checked, "oauth", JSON.stringify(bundle), user, pending.connectionId);
    });
    const previous = this.record(service);
    if (this.oauthOf(service)?.dynamicRegistration && (!previous || previous.id !== source.id || previous.appVersion !== source.appVersion)) throw new KeyConnectorError("Collegamento annullato. Riparti da Connettori.", 409);
    const agents = previous?.agents || [];
    const meta = KEY_SERVICES[service];
    await this.vault.put({ name: meta.secret, value: JSON.stringify(bundle), description: `Connettore ${meta.name} · token OAuth${checked.account ? ` di ${checked.account}` : ""}`, agents, by: this.by(user) });
    this.access.set(meta.secret, bundle);
    const quick = pending.mode === "quick" ? { mode: "quick", appSecrets: [this.quickClientName(service)] } : { mode: "oauth" };
    const next = { ...(previous || {}), service, agents, ...this.settled(service, checked, previous), status: "connected", ...quick, connectedBy: user.id, connectedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), id: previous?.id || `kc_${randomBytes(6).toString("hex")}` };
    this.save([...this.records().filter((item) => item.service !== service), next]);
    this.log({ type: "connector", text: `connettore ${meta.name}: autorizzato con OAuth (${user.name})` });
    return next;
  }

  /** The access token of an OAuth connector, renewed with its refresh token when it is about to expire. */
  async oauthAccess(connector, record) {
    const name = this.tokenName(connector, record);
    if (this.refreshing.has(name)) return this.refreshing.get(name);
    const refresh = async () => {
      const stored = this.access.get(name) || JSON.parse(this.vault.value(this.store.vaultSecret(name)).toString("utf8"));
      if (stored.expires_at > Date.now() + 60000) { this.access.set(name, stored); return stored; }
      if (!stored.refresh_token) throw new Error(`${connector.name} needs a new authorisation: the owner authorises it again in Connettori`);
      let data;
      const brokered = Boolean(this.oauthOf(connector.id)?.broker);
      try { data = brokered ? await this.brokerCall(connector.id, "refresh", { grant: stored.grant, refresh_token: stored.refresh_token }) : await this.tokenCall(connector.id, { grant_type: "refresh_token", refresh_token: stored.refresh_token }, record); }
      catch { throw new Error(`${connector.name} did not renew the authorisation: the owner authorises it again in Connettori`); }
      if (brokered && String(data.email || "").toLowerCase() !== record.account) throw new Error(`${connector.name} answered for another account: the owner connects it again in Connettori`);
      const bundle = { ...this.bundle(stored, data), ...(brokered ? { grant: data.grant || stored.grant } : {}) };
      const current = this.records().find((item) => item.id === record.id && ["connected", "revocation_pending"].includes(item.status));
      if (!current || current.connectedAt !== record.connectedAt || current.appVersion !== record.appVersion || !this.store.vaultSecret(name)) throw new Error(`${connector.name} was disconnected during renewal`);
      await this.vault.put({ name, value: JSON.stringify(bundle), agents: current.agents || [], by: this.store.vaultSecret(name)?.createdBy || null, source: "connector" });
      this.access.set(name, bundle);
      return bundle;
    };
    const pending = refresh();
    this.refreshing.set(name, pending);
    try { return await pending; } finally { if (this.refreshing.get(name) === pending) this.refreshing.delete(name); }
  }

  /** What a connector keeps of a fresh identification, given the record it replaces (Lovable: workspaces and the default). */
  settled(service, checked, previous) {
    const connector = CONNECTORS.find((item) => item.id === service);
    return connector?.settle ? connector.settle(checked, previous) : checked;
  }

  /** The owner picks the workspace agents use when they name none; empty clears it. */
  updateDefaultWorkspace(service, workspace, user) {
    const records = this.records();
    const record = records.find((item) => item.id === this.record(service)?.id);
    if (!record || record.status !== "connected") throw new KeyConnectorError("Connettore non collegato.", 404);
    const id = clean(workspace, 120);
    if (id && !(record.workspaces || []).some((item) => item.id === id)) throw new KeyConnectorError("Questo account non vede quel workspace: aggiorna l'elenco e riprova.");
    record.defaultWorkspace = id;
    const chosen = (record.workspaces || []).find((item) => item.id === id);
    record.workspace = chosen?.name || (record.workspaces || []).map((item) => item.name).filter(Boolean).join(", ").slice(0, 120);
    record.updatedAt = new Date().toISOString();
    this.save(records);
    this.log({ type: "connector", text: `connettore ${KEY_SERVICES[service].name}: workspace predefinito ${chosen?.name || "nessuno"} (${user.name})` });
    return record;
  }

  /** Reads the account's workspaces again with the stored token (they change when the account joins or leaves one). */
  async refreshWorkspaces(service) {
    const connector = CONNECTORS.find((item) => item.id === service);
    const record = this.record(service);
    if (!connector?.settle || !record || record.status !== "connected") throw new KeyConnectorError("Connettore non collegato.", 404);
    this.vaultReady();
    let token;
    try {
      token = record.mode === "oauth" || record.mode === "quick" ? (await this.oauthAccess(connector, record)).access_token : this.vault.value(this.store.vaultSecret(this.tokenName(connector, record))).toString("utf8");
    } catch (error) { throw new KeyConnectorError(clean(error.message, 300) || `${connector.name} va autorizzato di nuovo.`, 409); }
    const request = async (url, options) => {
      const answer = await this.call(url, options);
      if (answer.status < 200 || answer.status >= 300) throw new KeyConnectorError(`${connector.name} non ha confermato l'account.`, 502);
      return answer;
    };
    let checked;
    try { checked = await connector.oauth.identify({ access: token, request, api: this.api(), mode: record.mode }); }
    catch (error) { throw error instanceof KeyConnectorError ? error : new KeyConnectorError(`${connector.name}: ${clean(error.message, 300)}`, 502); }
    const records = this.records();
    const current = records.find((item) => item.id === record.id && item.status === "connected");
    if (!current) throw new KeyConnectorError("Connettore scollegato nel frattempo.", 409);
    Object.assign(current, this.settled(service, checked, current), { updatedAt: new Date().toISOString() });
    this.save(records);
    return current;
  }

  updateAgents(service, agents, user, connectionId = "") {
    const records = this.records();
    const selected = this.selectedRecord(service, connectionId);
    const record = records.find((item) => item.id === selected?.id);
    if (!record) throw new KeyConnectorError("Connettore non collegato.", 404);
    if (record.status === "revocation_pending") throw new KeyConnectorError("Completa la revoca prima di collegare di nuovo il servizio.", 409);
    if (!Array.isArray(agents) || agents.some((id) => !this.store.agent(id))) throw new KeyConnectorError("Scegli agenti validi.");
    record.agents = [...new Set(agents.map(String))];
    record.updatedAt = new Date().toISOString();
    this.save(records);
    if (record.status === "connected" && KEY_SERVICES[service].secret) this.vaultReady().update(this.tokenName(KEY_SERVICES[service], record), { agents: record.agents }, this.by(user));
    return record;
  }

  async disconnect(service, user = null, connectionId = "") {
    const record = this.selectedRecord(service, connectionId);
    if (!record) throw new KeyConnectorError("Connettore non collegato.", 404);
    const oauth = this.oauthOf(service);
    if (oauth?.revoke && record.mode === "oauth" && ["connected", "revocation_pending"].includes(record.status)) {
      this.save(this.records().map((item) => item.id === record.id ? { ...item, status: "revocation_pending", agents: [], updatedAt: new Date().toISOString() } : item));
      this.vaultReady().update(this.tokenName(KEY_SERVICES[service], record), { agents: [] }, user ? this.by(user) : null);
      for (const [nonce, pending] of this.pending) if (pending.service === service && (!multiOf(service) || pending.connectionId === record.id)) this.pending.delete(nonce);
      const name = this.tokenName(KEY_SERVICES[service], record);
      const renewal = this.refreshing.get(name);
      if (renewal) { try { await renewal; } catch { /* revocation still uses the latest stored token */ } }
      const bundle = this.access.get(name) || JSON.parse(this.vault.value(this.store.vaultSecret(name)).toString("utf8"));
      let response;
      try {
        const { headers, form } = this.clientForm(service, { token: bundle.refresh_token || bundle.access_token, token_type_hint: bundle.refresh_token ? "refresh_token" : "access_token" }, record);
        response = await this.fetch(oauth.revoke, { method: "POST", headers, body: form.toString(), signal: AbortSignal.timeout(20000) });
      } catch { /* handled below without provider bodies */ }
      if (!response?.ok) return { revocationPending: true };
    }
    for (const [nonce, pending] of this.pending) if (pending.service === service && (!multiOf(service) || pending.connectionId === record.id)) this.pending.delete(nonce);
    const remaining = this.records().filter((item) => item.id !== record.id);
    this.save(remaining);
    const secretName = this.tokenName(KEY_SERVICES[service], record);
    this.access.delete(secretName);
    this.access.delete(service);
    const inUse = new Set(remaining.filter((item) => item.service === service).flatMap((item) => [this.tokenName(KEY_SERVICES[service], item), ...(item.appSecrets || (item.mode === "oauth" ? KEY_SERVICES[service].appSecrets || [] : []))]));
    const names = [["connected", "revocation_pending"].includes(record.status) ? secretName : null, ...(multiOf(service) && record.mode !== "oauth" ? [] : record.appSecrets || KEY_SERVICES[service].appSecrets || [])].filter((name) => name && !inUse.has(name));
    for (const name of names) { try { this.vault?.remove(name, user ? this.by(user) : null); } catch { /* the value is already gone */ } }
    this.log({ type: "connector", text: `connettore ${KEY_SERVICES[service].name}: scollegato` });
  }

  /** The connector tools this agent may use: only connected services whose key the owner gave it. */
  toolsFor(agent) {
    const google = this.google?.toolsFor(agent) || [];
    if (!agent || !this.vault?.enabled) return google;
    const connected = this.records().filter((record) => !record.disconnected && record.status === "connected");
    return google.concat(CONNECTORS.filter((connector) => connector.kind !== "google").flatMap((connector) => {
      const records = connected.filter((record) => record.service === connector.id && this.allowed(record, connector, agent));
      if (!records.length) return [];
      return (connector.toolsFor ? connector.toolsFor(records[0]) : connector.tools || []).map((tool) => {
        const dress = (definition) => (connector.dress ? connector.dress(definition, records[0]) : definition);
        const multi = connector.multi;
        if (!multi) return dress(toolDefinition(tool, records[0]));
        if (connector.id !== "linear" && records.length === 1) return dress(toolDefinition(tool, records[0]));
        const definition = toolDefinition(tool, connector.id === "linear" ? records[0] : { mode: records[0].mode });
        const labels = records.map((record) => this.connectionLabel(connector.id, record));
        const identity = records.map((record) => multi.describe(record)).join("; ");
        return { ...definition, description: `${definition.description} Available ${multi.noun}s: ${identity}. ${records.length > 1 ? `Choose ${multi.param} explicitly for every call.` : `${multi.param[0].toUpperCase()}${multi.param.slice(1)} is optional when only one is authorised.`}`, parameters: { ...definition.parameters, properties: { ...definition.parameters.properties, [multi.param]: { type: "string", enum: labels, description: `The authorised ${connector.name} ${multi.noun} for this call` } }, required: [...(definition.parameters.required || []), ...(records.length > 1 ? [multi.param] : [])] } };
      });
    }));
  }

  allowed(record, connector, agent) {
    const secret = this.store.vaultSecret(this.tokenName(connector, record));
    return Boolean(secret && (record.agents || []).includes(agent.id) && this.vault.canUse(secret, agent));
  }

  handles(name) { return Boolean(connectorForTool(name)); }

  summarize(name, args) { return summarizeTool(name, args || {}); }

  /** Answers the HTTP status and JSON of a call, without throwing on a refusal: the agent reads it. */
  async call(url, { method = "GET", headers = {}, body, raw, timeout = 30000 } = {}) {
    let response, body_ = "";
    try {
      response = await this.fetch(url, { method, headers: { Accept: "application/json", ...headers }, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
      body_ = await response.text();
    } catch {
      return { status: 0, data: null, headers: {}, text: "" };
    }
    let data = null;
    try { data = body_ ? JSON.parse(body_) : null; } catch { data = null; }
    return { status: response.status, data, headers: Object.fromEntries(response.headers), text: body_ };
  }

  /** Runs a connector tool for an agent: Cora takes the key from the vault, the agent gets only the service's answer. */
  async runTool(agent, name, args = {}, { readFile = null, writeFile = null } = {}) {
    const connector = connectorForTool(name), tool = toolFor(name);
    if (connector?.kind === "google") return this.google ? this.google.runTool(agent, name, args || {}, { readFile, writeFile }) : { text: "error: Google is not available on this Cora" };
    let record = connector && this.record(connector.id);
    if (connector?.multi) {
      const { param, noun } = connector.multi;
      const records = this.connections(connector.id);
      const allowed = this.vault?.enabled ? records.filter((item) => this.allowed(item, connector, agent)) : [];
      const selected = clean(args?.[param], 200).toLowerCase();
      if (selected) record = allowed.find((item) => this.connectionLabel(connector.id, item).toLowerCase() === selected || item.id.toLowerCase() === selected);
      else {
        if (allowed.length > 1) return { text: `error: choose ${param} explicitly: ${allowed.map((item) => this.connectionLabel(connector.id, item)).join(", ")}` };
        record = allowed[0] || record;
      }
      if (selected && !record) return { text: `error: you are not authorised for that ${connector.name} ${noun}: the owner picks the agents in its card in Connettori` };
      if (!(tool?.parameters?.properties || {})[param]) { args = { ...args }; delete args[param]; }
    }
    if (connector?.id === "linear") {
      for (const key of ["issue", "project"]) {
        const target = typeof args?.[key] === "string" && args[key].match(/^https:\/\/linear\.app\/([^/]+)\//i);
        if (target && record && target[1].toLowerCase() !== record.workspace.toLowerCase()) return { text: "error: the Linear URL belongs to a different workspace; choose its authorised workspace explicitly" };
      }
    }
    if (!connector || !record || record.status !== "connected") return { text: `error: ${connector?.name || name} is not connected: the owner connects it in Connettori` };
    if (!this.vault?.enabled || !this.allowed(record, connector, agent)) return { text: `error: you are not authorised for ${connector.name}: the owner picks the agents in its card in Connettori` };
    let token = "", hidden = [];
    let result;
    try {
      if (record.mode === "oauth" || record.mode === "quick") {
        const bundle = await this.oauthAccess(connector, record);
        token = bundle.access_token; hidden = [bundle.refresh_token];
      } else token = this.vault.value(this.store.vaultSecret(this.tokenName(connector, record))).toString("utf8");
      const request = async (url, options) => {
        const answer = await this.call(url, options);
        if (!answer.status) throw new Error(`${connector.name} does not answer: try again shortly`);
        return answer;
      };
      const current = this.records().find((item) => item.id === record.id && item.status === "connected");
      if (!current || !this.allowed(current, connector, agent)) throw new Error(`you are not authorised for ${connector.name}`);
      const dressed = this.store.agent?.(agent.id) || agent;
      if (connector.prepare) args = connector.prepare(tool, args || {}, current);
      const base = { token, request, api: this.api(), record, agent: { id: agent.id, name: dressed.name || agent.name || "", avatarUrl: dressed.avatarUrl || "" }, readFile, writeFile };
      result = { data: await tool.run(args || {}, connector.context ? connector.context(base) : base) };
    } catch (error) {
      result = { error: error.message };
    }
    const hide = (text) => [token, ...hidden].filter((value) => value && value.length > 7).reduce((out, value) => out.split(value).join("[key]"), text);
    if (result.error !== undefined) return { text: hide(`error: ${result.error}`) };
    const text = JSON.stringify(result.data ?? null);
    const LIMIT = 40000;
    return { text: hide(text.length > LIMIT ? `${text.slice(0, LIMIT)}\n[truncated at ${LIMIT} of ${text.length} characters: ask for fewer fields or fewer items]` : text) };
  }
}
