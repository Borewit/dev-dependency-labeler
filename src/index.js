import { appendFileSync, readFileSync } from 'node:fs';
import { createGitHub } from './github.js';
import { labelPull } from './label.js';

function input(name, fallback) {
  return process.env[`INPUT_${name.toUpperCase()}`]?.trim() || fallback;
}

/** A comma- or newline-separated list; an empty input means no labels. */
function labelList(name, fallback) {
  const value = process.env[`INPUT_${name.toUpperCase()}`] ?? fallback;
  return value
    .split(/[,\n]/)
    .map(label => label.trim())
    .filter(Boolean);
}

// Workflow commands must not contain raw newlines or the command delimiters.
function escapeCommand(message) {
  return message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

const log = {
  info: message => console.log(message),
  warning: message => console.log(`::warning::${escapeCommand(message)}`)
};

try {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (!event.pull_request) {
    throw new Error('Run this action on a pull_request or pull_request_target event');
  }
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/');
  const github = createGitHub({ token: input('github-token'), apiUrl: process.env.GITHUB_API_URL, owner, repo });
  const scope = await labelPull({
    github,
    pr: event.pull_request,
    labels: {
      runtime: {
        add: labelList('runtime-labels', 'dependencies'),
        remove: labelList('runtime-remove-labels', 'dev-dependencies')
      },
      development: {
        add: labelList('development-labels', 'dev-dependencies'),
        remove: labelList('development-remove-labels', 'dependencies')
      }
    },
    log
  });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `scope=${scope ?? ''}\n`);
  }
} catch (error) {
  console.log(`::error::${escapeCommand(error.message)}`);
  process.exitCode = 1;
}
