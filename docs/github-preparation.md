# Private GitHub repository handoff

This runbook prepares a first push and hosted CI verification. Source transfer, hosted
execution, and branch protection require owner approval. The local audit and browser
evidence are described in [release-gate.md](release-gate.md).

## Review the exact snapshot

The local audit stores its manifest under `frontend/artifacts/reports/phase4a3/repository-audit/`.
Use `initial-push-paths.txt` for the exact file allowlist, `initial-push-sha256.tsv` for sizes,
modes and hashes, and `proposed-tree.txt` for the complete Git tree. `excluded-worktree-paths.txt`
lists excluded regular files and symlinks. `excluded-refs.txt` lists tooling refs outside the
initial branch. Keep these local inventories and redacted scan reports out of the repository.

Review the staged diff as well as the manifest. The existing staged snapshot and the proposed
snapshot differ because the worktree contains later reviewed changes. Inspect the foundation
commit's identity locally with `git log -1 --format=fuller HEAD`. It contains author and
committer email fields outside GitHub's no-reply domain. An approved first push of this history
will transmit those fields. A no-reply email for the new commit only affects the new commit.
If disclosure is declined, stop and approve a separate reviewed history plan. [GitHub commit email settings](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address)

After approving the exact source and historical identity, run these in Bash from the
repository root. The tree check catches any changes since review, including extra staged files.

```bash
set -euo pipefail
audit=frontend/artifacts/reports/phase4a3/repository-audit
test "$(git branch --show-current)" = main
test "$(git rev-parse HEAD)" = "$(cat "$audit/base-commit.txt")"
GIT_LITERAL_PATHSPECS=1 git add --pathspec-from-file="$audit/initial-push-paths.txt"
test "$(git write-tree)" = "$(cat "$audit/proposed-tree.txt")"
git diff --cached --check
git diff --cached --stat
```

Scan the staged files and reachable history again before creating the commit. Keep the scan
output local. Review any findings and rotate confirmed secrets before transferring code.

```bash
umask 077
review_dir=$(mktemp -d)
mkdir "$review_dir/index"
git checkout-index --all --prefix="$review_dir/index/"
gitleaks dir "$review_dir/index" --redact=100 --report-format json --report-path "$review_dir/index.json"
gitleaks git . --log-opts='--all --reflog' --redact=100 --report-format json --report-path "$review_dir/history.json"
read -r -p 'Approved commit display name: ' commit_name
read -r -p 'GitHub-provided no-reply email: ' commit_email
test -n "$commit_name"
[[ "$commit_email" == *@users.noreply.github.com ]]
git -c user.name="$commit_name" -c user.email="$commit_email" commit -m 'Prepare RelayNote for private CI'
release_sha=$(git rev-parse HEAD)
test "$(git rev-parse "$release_sha^{tree}")" = "$(cat "$audit/proposed-tree.txt")"
test "$(git show -s --format=%P "$release_sha")" = "$(cat "$audit/base-commit.txt")"
test "$(git show -s --format=%ae "$release_sha")" = "$commit_email"
test "$(git show -s --format=%ce "$release_sha")" = "$commit_email"
gitleaks git . --log-opts='--all --reflog' --redact=100 --report-format json --report-path "$review_dir/committed-history.json"
```

## Create the private destination and approve the push

Confirm the owner account, repository name, access list, and included Actions usage before
creating a destination. Use the existing plan and a stop-usage budget where available. An
approved push to `main` will start CI automatically. Private repositories consume included
runner usage and artifact storage, and account policy determines whether usage can continue
beyond the allowance. [GitHub Actions billing](https://docs.github.com/en/actions/concepts/billing-and-usage) · [GitHub spending controls](https://docs.github.com/en/billing/how-tos/set-up-budgets)

After separate approval to create the private repository, use GitHub CLI with authenticated
access. This command creates an empty repository and leaves the local remote unset.

```bash
gh auth status --hostname github.com
read -r -p 'Approved OWNER/REPOSITORY: ' repo
[[ "$repo" =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_.-]+$ ]]
gh repo create "$repo" --private
test "$(gh repo view "$repo" --json visibility --jq .visibility)" = PRIVATE
```

After explicit approval to add the remote and send the exact commit, confirm the full SSH URL
and private visibility again. Push only one ref for the reviewed SHA. Repository mirrors and
all-ref pushes would include local history or refs outside this review.

```bash
test "$(gh repo view "$repo" --json visibility --jq .visibility)" = PRIVATE
ssh_url=$(gh repo view "$repo" --json sshUrl --jq .sshUrl)
test "$ssh_url" = "git@github.com:$repo.git"
test -z "$(git remote)"
git remote add origin "$ssh_url"
test "$(git rev-parse HEAD)" = "$release_sha"
test "$(git rev-parse "$release_sha^{tree}")" = "$(cat "$audit/proposed-tree.txt")"
test "$(git remote get-url --push --all origin)" = "$ssh_url"
git -c push.followTags=false push origin "$release_sha:refs/heads/main"
test "$(git ls-remote origin refs/heads/main | awk '{print $1}')" = "$release_sha"
test "$(gh repo view "$repo" --json defaultBranchRef --jq .defaultBranchRef.name)" = main
```

## Verify one hosted run

Use the run triggered by the approved push. For an approved manual run, first check that the
workflow exists on the default branch and the remote `main` still points to the reviewed SHA.

```bash
gh run list --repo "$repo" --workflow browser-tests.yml --commit "$release_sha" --event push
# Optional approved manual dispatch on the same remote SHA.
test "$(git ls-remote origin refs/heads/main | awk '{print $1}')" = "$release_sha"
gh workflow run browser-tests.yml --repo "$repo" --ref main
gh run list --repo "$repo" --workflow browser-tests.yml --commit "$release_sha" --event workflow_dispatch
```

Select the desired run ID and record the verified run URL. Successful local tests and a
successful individual matrix leg are separate evidence.

```bash
read -r -p 'Hosted run ID: ' run_id
[[ "$run_id" =~ ^[0-9]+$ ]]
gh run watch "$run_id" --repo "$repo" --exit-status
gh run view "$run_id" --repo "$repo" --json headSha,conclusion,jobs,url >"$review_dir/hosted-run.json"
python3 - "$review_dir/hosted-run.json" "$release_sha" <<'PY'
import json
from pathlib import Path
import sys

run = json.loads(Path(sys.argv[1]).read_text())
expected = {"frontend", "backend", "browser (chromium)", "browser (firefox)",
            "browser (webkit)", "RelayNote required checks"}
jobs = run["jobs"]
assert run["headSha"] == sys.argv[2] and run["conclusion"] == "success"
assert len(jobs) == len(expected) and {job["name"] for job in jobs} == expected
assert all(job["conclusion"] == "success" for job in jobs)
print(run["url"])
PY
```

## Protect `main`

GitHub documents branch protection for private repositories on Pro, Team, and Enterprise
plans. If the existing plan lacks this control, leave branch protection and staging pending.
Keep the repository private and leave plan changes for a separate owner decision.
[Branch protection availability](https://docs.github.com/en/rest/branches/branch-protection)

After a successful run and approval to configure protection on the newly created branch,
use the observed GitHub Actions app ID. For a branch with existing rules, review those rules
first and add the check without replacing unrelated settings.

```bash
app_id=$(gh api "repos/$repo/commits/$release_sha/check-runs" --paginate \
  --jq '.check_runs[] | select(.name == "RelayNote required checks" and .app.slug == "github-actions" and .conclusion == "success") | .app.id' | sort -u)
[[ "$app_id" =~ ^[0-9]+$ ]]
gh api --method PUT "repos/$repo/branches/main/protection" --input - <<JSON
{
  "required_status_checks": {"strict": true, "contexts": [], "checks": [
    {"context": "RelayNote required checks", "app_id": $app_id}
  ]},
  "enforce_admins": true,
  "required_pull_request_reviews": {"required_approving_review_count": 0},
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
gh api "repos/$repo/branches/main/protection" \
  --jq '{checks:.required_status_checks.checks, strict:.required_status_checks.strict, enforce_admins:.enforce_admins.enabled, force_pushes:.allow_force_pushes.enabled, deletions:.allow_deletions.enabled}'
```

The zero-review count is for a single-maintainer repository. The required pull request still
needs a current base and a green check from GitHub Actions. Adjust the review count with the owner if the
repository has reviewers. [Required check API](https://docs.github.com/en/rest/branches/branch-protection#update-branch-protection)
