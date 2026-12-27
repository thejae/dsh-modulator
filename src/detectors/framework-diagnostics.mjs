import { pythonToolInvocation } from '../shell-command.mjs';

function migrationCommand(words) {
  let args = words;
  if (['uv', 'poetry', 'pipenv'].includes(args[0]) && args[1] === 'run') args = args.slice(2);
  if (/^(?:python(?:3(?:\.\d+)?)?|py)$/.test(args[0])) args = args.slice(1);
  const action = /^(?:\.\/)?manage\.py$/.test(args[0]) ? args[1] :
    pythonToolInvocation(words, 'django')?.args[0] ?? pythonToolInvocation(words, 'django-admin')?.args[0];
  return ['migrate', 'makemigrations'].includes(action);
}

function railsCommand(words) {
  const [bin, sub] = words[0] === 'bundle' && words[1] === 'exec' ? words.slice(2) : words;
  return /^(?:(?:\.\/)?bin\/)?rails$/.test(bin) ? sub : null;
}

export const frameworkDiagnostics = {
  'django-migration-conflict': {
    output: /^(?:CommandError:\s*)?Conflicting migrations detected; multiple leaf nodes in the migration graph:/m,
    command: migrationCommand,
  },
  'rails-pending-migration': {
    output: /^(?:ActiveRecord::PendingMigrationError\b|Migrations are pending\. To resolve this issue, run:)/m,
    command: words => ['test', 'test:system'].includes(railsCommand(words)),
  },
  'rails-irreversible': {
    output: /^ActiveRecord::IrreversibleMigration\b/m,
    command: words => ['db:rollback', 'db:migrate:down', 'db:migrate:redo'].includes(railsCommand(words)),
  },
  'flutter-async-context': {
    output: /^[^\r\n]{0,600}\.dart:\d+:\d+[^\r\n]{0,400}(?:•| - )\s*use_build_context_synchronously[ \t]*\r?$/m,
    command: words => {
      const [bin, sub] = words[0] === 'fvm' ? words.slice(1) : words;
      return (bin === 'flutter' || bin === 'dart') && sub === 'analyze';
    },
  },
};
