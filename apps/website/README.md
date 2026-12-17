# FUO website

Static site: `index.html`, `news.json` and `img/`. No build step; serve the folder with any web server.

## Connect it to the FUO server
Set `const API=''` near the end of `index.html` to the server address (for example `https://api.example.com`).
While it is empty, the forms tell visitors honestly that nothing was sent, and the assistant uses its built-in answers.

With the server connected:
- Pre-register form → `POST /v1/prelaunch/signups`
- Contact form → `POST /v1/website/contact` (staff read them at `GET /v1/admin/website/messages`)
- FUO Assistant → `POST /v1/website/assistant` (uses Claude when the server has an Anthropic key, otherwise built-in answers; chats are not stored)

Add the site's address to the server's `CORS_ORIGINS`.

## Add news
Add an entry to `news.json` (`id`, `date` as YYYY-MM-DD, `tag`, `title`, `summary`, `body` as a list of paragraphs). Newest shows first.

## Before going live
Have the Privacy, Terms and Cookies text in `index.html` checked by a lawyer, and add FUO's real contact email and phone.
