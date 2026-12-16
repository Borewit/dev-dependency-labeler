import { appendFileSync, readFileSync } from 'node:fs';
import { createGitHub } from './github.js';
import { labelOpenPulls, labelPull } from './label.js';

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
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/');
  const github = createGitHub({ token: input('github-token'), apiUrl: process.env.GITHUB_API_URL, owner, repo });
  const labels = {
    runtime: {
      add: labelList('runtime-labels', 'dependencies'),
      remove: labelList('runtime-remove-labels', 'dev-dependencies')
    },
    development: {
      add: labelList('development-labels', 'dev-dependencies'),
      remove: labelList('development-remove-labels', 'dependencies')
    }
  };
  if (event.pull_request) {
    const scope = await labelPull({ github, pr: event.pull_request, labels, log });
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `scope=${scope ?? ''}\n`);
    }
  } else {
    // Without a pull request, such as on workflow_dispatch or schedule: label all open Dependabot pull requests.
    const results = await labelOpenPulls({ github, labels, log });
    const failed = results.filter(result => result.error);
    if (failed.length) {
      throw new Error(`Failed to label ${failed.map(result => `#${result.number}`).join(', ')}`);
    }
  }
} catch (error) {
  console.log(`::error::${escapeCommand(error.message)}`);
  process.exitCode = 1;
}
