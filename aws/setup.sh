#!/usr/bin/env bash
# One-time setup: lets the daily-log-review workflow read the family-tree logs through OIDC.
# Needs an AWS profile that can change IAM:
#   AWS_PROFILE=<admin profile> bash aws/setup.sh
set -euo pipefail
cd "$(dirname "$0")"
: "${AWS_PROFILE:?Set AWS_PROFILE to a profile that can change IAM}"
export AWS_PAGER=""

role=family-tree-log-review
account=$(aws sts get-caller-identity --query Account --output text | tr -d '\r')
policy() { sed "s/ACCOUNT_ID/$account/g" "$1"; }

aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com

aws iam create-role --role-name "$role" \
  --description "Read-only access for the daily family-tree log review" \
  --assume-role-policy-document "$(policy trust-policy.json)"

aws iam put-role-policy --role-name "$role" --policy-name read-logs \
  --policy-document "$(policy permissions-policy.json)"

echo "Role ARN: arn:aws:iam::$account:role/$role"
