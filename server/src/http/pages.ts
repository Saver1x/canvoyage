// The two HTML pages the server serves: the invitation page and the admin console. Everything dynamic is escaped,
// and both pages run under a nonce-based Content-Security-Policy (see sendHtml).
import { escapeHtml } from "../util/text.ts";

const ROLE_RU: Record<string, string> = { owner: "владелец", editor: "редактор", viewer: "наблюдатель" };
const ROLE_EN: Record<string, string> = { owner: "owner", editor: "editor", viewer: "viewer" };

const BASE_STYLE = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f3f4f7; color: #1c1e23; }
@media (prefers-color-scheme: dark) { body { background: #17181c; color: #e6e7ea; } .card { background: #22242a; } .en { color: #9ea3ae; } code { background: #2c2f37; } }
main.card { max-width: 560px; margin: 8vh auto; padding: 28px 28px 24px; background: #fff; border-radius: 14px; box-shadow: 0 6px 30px rgba(0, 0, 0, .12); }
h1 { font-size: 1.35rem; margin: 0 0 4px; }
.en { color: #666b78; font-size: .93em; }
p { margin: 10px 0; }
a.btn { display: block; text-align: center; margin: 22px 0; padding: 13px 16px; border-radius: 10px; background: #6d4aff; color: #fff; text-decoration: none; font-weight: 600; }
a.btn small { display: block; font-weight: 400; opacity: .85; }
ol { padding-left: 22px; } li { margin: 10px 0; }
code { display: block; padding: 8px 10px; border-radius: 8px; background: #eef0f4; word-break: break-all; font-size: .88em; }
`;

export interface JoinPageData {
	state: "ok" | "invalid" | "expired" | "used_up";
	projectName?: string;
	ownerLogin?: string;
	role?: string;
	deepLink?: string;
	pageUrl?: string;
}

export function joinPageHtml(nonce: string, data: JoinPageData): string {
	const name = escapeHtml(data.projectName ?? "");
	const owner = escapeHtml(data.ownerLogin ?? "");
	const roleRu = escapeHtml(ROLE_RU[data.role ?? ""] ?? "");
	const roleEn = escapeHtml(ROLE_EN[data.role ?? ""] ?? "");
	let body: string;
	if (data.state === "ok") {
		body = `
<h1>Приглашение в проект «${name}»</h1>
<p class="en">Invitation to the project “${name}”</p>
<p>Вас приглашает <b>${owner}</b>, ваша роль: <b>${roleRu}</b>.<br><span class="en">Invited by <b>${owner}</b>, your role: <b>${roleEn}</b>.</span></p>
<a class="btn" href="${escapeHtml(data.deepLink ?? "")}">Открыть в Obsidian<small>Open in Obsidian</small></a>
<ol>
<li>Установите Obsidian и плагин Canvoyage.<br><span class="en">Install Obsidian and the Canvoyage plugin.</span></li>
<li>Нажмите кнопку «Открыть в Obsidian».<br><span class="en">Click “Open in Obsidian”.</span></li>
<li>Войдите через GitHub (или как гость) и выберите папку для проекта.<br><span class="en">Sign in with GitHub (or as a guest) and choose a folder for the project.</span></li>
</ol>
<p>Если кнопка ничего не делает, скопируйте этот адрес в плагин:<br><span class="en">If the button does nothing, copy this address into the plugin:</span></p>
<code>${escapeHtml(data.pageUrl ?? "")}</code>`;
	} else {
		const [ru, en] =
			data.state === "expired"
				? ["Срок действия приглашения истёк.", "This invitation has expired."]
				: data.state === "used_up"
					? ["Приглашение уже использовано максимальное число раз.", "This invitation has been used the maximum number of times."]
					: ["Приглашение не найдено или отозвано.", "This invitation was not found or has been revoked."];
		body = `<h1>${ru}</h1><p class="en">${en}</p><p>Попросите владельца проекта прислать новую ссылку.<br><span class="en">Ask the project owner for a new link.</span></p>`;
	}
	return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Canvoyage</title>
<style nonce="${nonce}">${BASE_STYLE}</style>
</head>
<body>
<main class="card">
${body}
</main>
</body>
</html>
`;
}

const ADMIN_STYLE = `
main.card { max-width: 980px; }
input, button, select { font: inherit; padding: 6px 10px; border-radius: 8px; border: 1px solid #b9bdc7; background: transparent; color: inherit; }
button { cursor: pointer; background: #6d4aff; color: #fff; border-color: #6d4aff; }
button.warn { background: #c0392b; border-color: #c0392b; }
table { width: 100%; border-collapse: collapse; margin: 8px 0 18px; font-size: .9em; }
th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid rgba(128, 128, 128, .3); vertical-align: top; }
h2 { font-size: 1.05rem; margin: 22px 0 6px; }
#msg { min-height: 1.4em; color: #c0392b; }
.hidden { display: none; }
`;

const ADMIN_SCRIPT = `
(function () {
  var KEY = "ct-admin-token";
  var token = sessionStorage.getItem(KEY) || "";
  var msg = document.getElementById("msg");
  function $(id) { return document.getElementById(id); }
  function say(text) { msg.textContent = text || ""; }
  function api(method, path, body) {
    var headers = { Authorization: "Bearer " + token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetch(path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) }).then(function (res) {
      if (res.status === 204) return null;
      return res.json().then(function (data) {
        if (!res.ok) throw new Error((data && data.error && data.error.message) || ("HTTP " + res.status));
        return data;
      });
    });
  }
  function cell(row, text) { var td = document.createElement("td"); td.textContent = text == null ? "" : String(text); row.appendChild(td); return td; }
  function button(label, cls, onClick) { var b = document.createElement("button"); b.textContent = label; if (cls) b.className = cls; b.addEventListener("click", onClick); return b; }
  function fill(id, head, rows) {
    var table = $(id); table.textContent = "";
    var thead = document.createElement("tr");
    head.forEach(function (h) { var th = document.createElement("th"); th.textContent = h; thead.appendChild(th); });
    table.appendChild(thead);
    rows.forEach(function (r) { table.appendChild(r); });
  }
  function fmt(ms) { return ms ? new Date(ms).toLocaleString() : ""; }
  function bytes(n) { if (n > 1073741824) return (n / 1073741824).toFixed(2) + " GB"; if (n > 1048576) return (n / 1048576).toFixed(1) + " MB"; return Math.round(n / 1024) + " KB"; }
  function loadStats() {
    return api("GET", "/api/admin/stats").then(function (s) {
      var rows = [["Users / Пользователи", s.users + " (guests " + s.guests + ")"], ["Projects / Проекты", s.projects], ["Online / Онлайн", s.online + " (" + s.connections + " connections)"], ["Database / База", bytes(s.dbBytes)], ["Documents / Документы", bytes(s.docBytes)], ["Attachments / Вложения", bytes(s.blobBytes)], ["Free disk / Свободно", bytes(s.freeDiskBytes)], ["Version", s.serverVersion], ["Uptime", Math.round(s.uptimeSeconds / 60) + " min"]];
      fill("stats", ["", ""], rows.map(function (r) { var tr = document.createElement("tr"); cell(tr, r[0]); cell(tr, r[1]); return tr; }));
    });
  }
  function loadUsers() {
    return api("GET", "/api/admin/users?q=" + encodeURIComponent($("q").value)).then(function (d) {
      fill("users", ["Login", "Name", "Kind", "Projects", "Last login", "Banned", ""], d.users.map(function (u) {
        var tr = document.createElement("tr");
        cell(tr, u.login); cell(tr, u.name); cell(tr, u.kind); cell(tr, u.projects); cell(tr, fmt(u.lastLoginAt)); cell(tr, u.banned ? (u.banReason || "yes") : "");
        var td = document.createElement("td");
        td.appendChild(button(u.banned ? "Unban / Разбанить" : "Ban / Забанить", u.banned ? "" : "warn", function () {
          var reason = u.banned ? undefined : (prompt("Reason / Причина (optional)") || undefined);
          api("POST", "/api/admin/users/" + encodeURIComponent(u.id) + "/ban", { banned: !u.banned, reason: reason }).then(loadUsers).catch(function (e) { say(e.message); });
        }));
        tr.appendChild(td); return tr;
      }));
    });
  }
  function loadProjects() {
    return api("GET", "/api/admin/projects").then(function (d) {
      fill("projects", ["Name", "Owner", "Members", "Size", "Updated", "State", ""], d.projects.map(function (p) {
        var tr = document.createElement("tr");
        cell(tr, p.name); cell(tr, p.owner); cell(tr, p.members); cell(tr, bytes(p.bytes)); cell(tr, fmt(p.updatedAt)); cell(tr, p.deletedAt ? "deleted " + fmt(p.deletedAt) : "");
        var td = document.createElement("td");
        if (!p.deletedAt) td.appendChild(button("Delete / Удалить", "warn", function () {
          if (confirm("Delete project " + p.name + "?")) api("DELETE", "/api/admin/projects/" + encodeURIComponent(p.id)).then(loadProjects).catch(function (e) { say(e.message); });
        }));
        tr.appendChild(td); return tr;
      }));
    });
  }
  function loadAudit() {
    return api("GET", "/api/admin/audit?limit=100").then(function (d) {
      fill("audit", ["Time", "Actor", "Action", "Target", "Project"], d.entries.map(function (e) {
        var tr = document.createElement("tr"); cell(tr, fmt(e.at)); cell(tr, e.actor); cell(tr, e.action); cell(tr, e.target); cell(tr, e.projectId); return tr;
      }));
    });
  }
  function loadAll() {
    say("");
    return Promise.all([loadStats(), loadUsers(), loadProjects(), loadAudit()]).then(function () {
      $("login").classList.add("hidden"); $("panel").classList.remove("hidden");
    }).catch(function (e) { $("panel").classList.add("hidden"); $("login").classList.remove("hidden"); say(e.message); });
  }
  $("enter").addEventListener("click", function () { token = $("token").value.trim(); sessionStorage.setItem(KEY, token); $("token").value = ""; loadAll(); });
  $("find").addEventListener("click", function () { loadUsers().catch(function (e) { say(e.message); }); });
  $("refresh").addEventListener("click", loadAll);
  $("backup").addEventListener("click", function () { api("POST", "/api/admin/backup", {}).then(function (d) { say("Backup: " + d.file); }).catch(function (e) { say(e.message); }); });
  $("leave").addEventListener("click", function () { sessionStorage.removeItem(KEY); token = ""; $("panel").classList.add("hidden"); $("login").classList.remove("hidden"); });
  if (token) loadAll();
})();
`;

export function adminPageHtml(nonce: string): string {
	return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Canvoyage — admin</title>
<style nonce="${nonce}">${BASE_STYLE}${ADMIN_STYLE}</style>
</head>
<body>
<main class="card">
<h1>Canvoyage — администрирование</h1>
<p class="en">Server administration</p>
<p id="msg"></p>
<div id="login">
<p>Вставьте токен администратора из файла <code>admin-token.txt</code> в папке данных.<br><span class="en">Paste the admin token from <code>admin-token.txt</code> in the data folder.</span></p>
<input id="token" type="password" size="48" autocomplete="off" placeholder="admin token">
<button id="enter">Войти / Enter</button>
</div>
<div id="panel" class="hidden">
<p><button id="refresh">Обновить / Refresh</button> <button id="backup">Резервная копия / Backup now</button> <button id="leave">Выйти / Sign out</button></p>
<h2>Состояние / Status</h2><table id="stats"></table>
<h2>Пользователи / Users</h2>
<p><input id="q" placeholder="login or name"> <button id="find">Найти / Search</button></p>
<table id="users"></table>
<h2>Проекты / Projects</h2><table id="projects"></table>
<h2>Журнал / Audit log</h2><table id="audit"></table>
</div>
</main>
<script nonce="${nonce}">${ADMIN_SCRIPT}</script>
</body>
</html>
`;
}
