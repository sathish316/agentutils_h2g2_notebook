async function call(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

const nb = (name) => `/api/notebooks/${encodeURIComponent(name)}`;

export const api = {
  notebooks: () => call('GET', '/api/notebooks'),
  createNotebook: (body) => call('POST', '/api/notebooks', body),
  setTags: (name, tags) => call('PUT', `${nb(name)}/tags`, { tags }),
  setDetails: (name, body) => call('PUT', `${nb(name)}/details`, body),
  archive: (name, archived) => call('POST', `${nb(name)}/archive`, { archived }),
  folders: () => call('GET', '/api/folders'),
  createFolder: (body) => call('POST', '/api/folders', body),
  renameFolder: (body) => call('PUT', '/api/folders', body),
  deleteFolder: (body) => call('DELETE', '/api/folders', body),
  setFolder: (name, folder) => call('PUT', `${nb(name)}/folder`, { folder }),
  places: () => call('GET', '/api/places'),
  setPlace: (name, place) => call('PUT', `${nb(name)}/place`, { place }),
  sync: (name) => call('POST', `${nb(name)}/sync`),
  notebook: (name) => call('GET', nb(name)),
  ask: (name, body) => call('POST', `${nb(name)}/ask`, body),
  cancel: (name) => call('POST', `${nb(name)}/cancel`),
  reset: (name) => call('POST', `${nb(name)}/reset`),
  autoApprove: (name, on) => call('POST', `${nb(name)}/auto-approve`, { on }),
  permission: (name, requestId, optionId) => call('POST', `${nb(name)}/permission`, { requestId, optionId }),
  agents: () => call('GET', '/api/agents'),
  testAgent: (id) => call('POST', `/api/agents/${encodeURIComponent(id)}/test`),
  freeBooks: () => call('GET', '/api/free-books'),
  openFreeBook: (url) => call('POST', '/api/free-books/open', { url }),
  freeBookLesson: (body) => call('POST', '/api/free-books/lesson', body),
  modes: () => call('GET', '/api/modes'),
  settings: () => call('GET', '/api/settings'),
  saveSettings: (patch) => call('PUT', '/api/settings', patch),
  events: (name) => new EventSource(`${nb(name)}/events`),
};
