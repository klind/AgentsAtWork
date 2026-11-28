import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commandGates } from '../commands.js';
import { failedTestsIn, gradle, maven } from '../failed-tests.js';
import type { StackAdapter } from '../stack.js';
import { trimmer } from '../trim.js';

/** What marks the root of a Maven or Gradle build. */
const MARKERS = ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'];

/**
 * The first line that looks like a failure from Maven, Gradle, the Java or Kotlin compiler, or a
 * test run.
 */
const ERROR = /^\[ERROR\]|BUILD FAILURE|FAILURE: Build failed|^> Task \S+ FAILED|^e: |\.(?:java|kt):\d+: error:|Tests run: \d+, Failures: [1-9]|Exception in thread/;

/** The JVM, Maven or Gradle (DESIGN.md section 6): the repository writes its commands; this reads their logs. */
export const jvmStack: StackAdapter = {
  id: 'jvm',

  async detect(repoRoot) {
    return MARKERS.some((marker) => existsSync(join(repoRoot, marker)));
  },

  ...commandGates,

  trimLog: trimmer(ERROR),

  failedTests: (log) => failedTestsIn(log, [maven, gradle]),
};
