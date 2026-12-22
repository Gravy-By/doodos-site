# DooDos admin API

The public site remains on GitHub Pages. This Worker is used only by the administrator and writes `products.json` to this repository.

## Deploy in Cloudflare Dashboard

1. Open **Workers & Pages** and create a Worker named `doodos-admin-api`.
2. Choose **Edit code**, replace the starter code with `worker.js` from this folder, then Deploy.
3. Open the Worker settings → Variables and Secrets. Add these as **Secrets**:
   - `ADMIN_PASSWORD` — choose the admin password (do not put it in GitHub).
   - `SESSION_SECRET` — a long random secret, at least 32 characters.
   - `GITHUB_TOKEN` — a GitHub fine-grained personal access token limited to this repository, with **Contents: Read and write** only.
4. Deploy the Worker again after adding secrets.
5. Copy its `workers.dev` URL. In `admin/index.html`, replace `https://SET-WORKER-NAME.workers.dev` with that URL and commit the change.

The Worker allows browser requests only from `https://web.doodos.online`. It does not proxy, host, or modify the public site. Do not add a Cloudflare proxy or change the DNS record for the GitHub Pages website.

## GitHub token

Create a fine-grained token for **Gravy-By/doodos-site** only. Grant **Contents: Read and write**. Do not grant access to other repositories or account permissions. Put the token in the Worker Secret named `GITHUB_TOKEN`; never commit it.

## API

- `POST /api/login` — password login; returns a short-lived signed token.
- `GET /api/products` — read catalog (requires token).
- `PUT /api/products` — validate and commit catalog (requires token).
- `GET /api/health` — health check.

The website itself reads `/products.json` from GitHub Pages. If the Worker is unavailable, the public site and its existing fallback product remain usable.
