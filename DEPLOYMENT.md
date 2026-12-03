The application is deployed exclusively to [GitHub Pages](https://brusafrost.github.io/Beta-club-points-trackers/).

The GitHub Actions workflow at `.github/workflows/deploy.yml` builds the Vite app and publishes the `dist/` directory when changes are pushed to `main`. It can also be started manually from the repository's **Actions** tab.

Verify a deployment under **Actions → Deploy to GitHub Pages**. A successful run publishes to the URL above.
