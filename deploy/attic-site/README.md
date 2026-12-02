# attic-site redirect

The old `attic-site` Vercel project only redirects to the canonical site, https://attic-pi.vercel.app
(the `attic` project, deployed from the repo root). Redeploy from this folder with:

    VERCEL_ORG_ID=<orgId from ../../.vercel/project.json> VERCEL_PROJECT_ID=prj_AhLdsQX2UHeYte8TDhS8jig4WlZP bunx vercel --prod --yes
