# React + TypeScript + Vite

Installation and Setup
Prerequisites
Install:
- Node.js 18 or newer
- npm
- Git
- A Supabase project
- A Mapbox access token
Optional, depending on the features being tested:
- CarAPI JWT
- Stripe test-mode account
- Supabase CLI
1. Download Zip and Extract

2. Install dependencies
npm install

3. Create the environment file
Create a file named .env.local in the project root:
VITE_SUPABASE_URL=your_supabase_project_url
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key
VITE_MAPBOX_TOKEN=your_mapbox_public_token

Do not place private keys in .env.local if they will be committed to GitHub.
4. Configure Supabase
The Supabase project must have the following configured before running the full application:
- Database tables and migrations
- Row-level security policies
- Database functions and triggers
- Deployed Edge Functions
- Supabase Storage buckets used by the application
- Authentication enabled
If using the existing project, the grader only needs the project URL and anonymous key. They do not need the Supabase service-role key.
5. Configure Edge Function secrets
Private secrets must be stored in Supabase Edge Function secrets, not in the frontend environment file:
supabase secrets set CARAPI_TOKEN="your_carapi_jwt"
supabase secrets set STRIPE_SECRET_KEY="sk_test_your_stripe_secret_key"

Deploy the required functions:
supabase functions deploy get-vehicle-mpg --no-verify-jwt
supabase functions deploy driver-verification --no-verify-jwt
supabase functions deploy payment-service --no-verify-jwt
supabase functions deploy stripe-onboarding --no-verify-jwt

Use Stripe test-mode keys only.
6. Start the development server
npm run dev

Open the local URL shown in the terminal, usually:
http://localhost:5173

7. Build for production
npm run build

To preview the production build locally:
npm run preview

Security Notes
Never commit these values:
STRIPE_SECRET_KEY
CARAPI_TOKEN
SUPABASE_SERVICE_ROLE_KEY

Only the Supabase URL, Supabase anonymous key, and Mapbox public token should be used by the frontend. Ensure .env.local is listed in .gitignore.


This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])

```

You can also install [eslint-plugin-react-x](https://npmx.dev/package/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://npmx.dev/package/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])

```
