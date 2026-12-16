/**
 * The few GitHub REST API calls the labeler needs.
 */
export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createGitHub({ token, apiUrl = 'https://api.github.com', owner, repo, fetch = globalThis.fetch }) {
  async function send(method, path, { body, accept = 'application/vnd.github+json' } = {}) {
    const response = await fetch(`${apiUrl}/repos/${owner}/${repo}${path}`, {
      method,
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) {
      throw new GitHubError(`${method} ${path}: ${response.status} ${response.statusText}`, response.status);
    }
    return response;
  }

  async function request(method, path, body) {
    const response = await send(method, path, { body });
    return response.status === 204 ? undefined : response.json();
  }

  async function paginate(path) {
    const items = [];
    for (let page = 1; ; ++page) {
      const separator = path.includes('?') ? '&' : '?';
      const batch = await request('GET', `${path}${separator}per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) {
        return items;
      }
    }
  }

  return {
    listFiles: number => paginate(`/pulls/${number}/files`),
    listCommits: number => paginate(`/pulls/${number}/commits`),
    getPull: number => request('GET', `/pulls/${number}`),
    listOpenPulls: () => paginate('/pulls?state=open'),
    /** @returns {Promise<string[]>} Paths of all files in the commit's tree */
    async listPaths(ref) {
      const tree = await request('GET', `/git/trees/${encodeURIComponent(ref)}?recursive=1`);
      if (tree.truncated) {
        throw new Error(`The file tree of ${ref} is too large to list`);
      }
      return tree.tree.filter(entry => entry.type === 'blob').map(entry => entry.path);
    },
    mergeBase: async (base, head) => (await request('GET', `/compare/${base}...${head}`)).merge_base_commit.sha,
    /** @returns {Promise<string | undefined>} The file's text, or `undefined` if it does not exist */
    async readFile(ref, path) {
      // The raw media type also serves files over 1 MB, which come without content otherwise.
      try {
        const response = await send(
          'GET',
          `/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
          {
            accept: 'application/vnd.github.raw+json'
          }
        );
        return await response.text();
      } catch (error) {
        if (error.status === 404) {
          return undefined;
        }
        throw error;
      }
    },
    addLabels: (number, names) => request('POST', `/issues/${number}/labels`, { labels: names }),
    async removeLabel(number, name) {
      try {
        await request('DELETE', `/issues/${number}/labels/${encodeURIComponent(name)}`);
      } catch (error) {
        if (error.status !== 404) {
          throw error;
        }
      }
    }
  };
}
