const required = [
  { name: 'EXPO_PUBLIC_API_BASE_URL', https: true },
  { name: 'EXPO_PUBLIC_SUPABASE_URL', https: true },
  { name: 'EXPO_PUBLIC_SUPABASE_ANON_KEY', https: false },
  { name: 'EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID', https: false },
];

const errors = [];
for (const { name, https } of required) {
  const val = (process.env[name] ?? '').trim();
  if (!val) {
    errors.push(`Missing required environment variable: ${name}`);
  } else if (https && !val.startsWith('https://')) {
    errors.push(`${name} must start with https:// (got "${val}")`);
  }
}

if (errors.length > 0) {
  console.error('EAS build aborted — invalid environment configuration:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log('All required EXPO_PUBLIC_* environment variables are present.');