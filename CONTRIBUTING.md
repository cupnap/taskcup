# Contributing

Open an issue before starting a large change, so that we can agree on the approach.

1. Run `make up` to start the stack.
2. Write a test that fails without your change.
3. Run `make lint`, `make typecheck` and the tests for the code you touched. `make test-api API_TESTS=test/name.api.test.ts` runs one server suite, and `make test-e2e E2E_TESTS=e2e/name.spec.ts` runs one browser suite.
4. Database changes need a new migration. Released migrations are never edited.
5. Interface text starts in English and needs all [15 languages](https://cupnap.github.io/taskcup/development/). A machine translation is fine as a draft, just say so in the pull request.

By contributing you confirm that you wrote the change or may submit it, and license it under the license of the directory you are changing.
