{
  pkgs,
  lib,
  config,
  ...
}:

let
  # Only root can mount with the store's fusermount3, because a store file is never setuid. NixOS
  # keeps its setuid copy in /run/wrappers/bin. A CI job pod has no such copy and runs as root.
  fusermount3 = pkgs.writeShellScriptBin "fusermount3" ''
    wrapper=/run/wrappers/bin/fusermount3
    if [ -u "$wrapper" ]; then
      exec "$wrapper" "$@"
    fi
    exec ${lib.getExe' pkgs.fuse3.bin "fusermount3"} "$@"
  '';
in
{
  packages = [
    pkgs.actionlint
    pkgs.bun
    pkgs.coreutils
    # The mount runs fusermount3 to clear a mountpoint that a killed mount left mounted.
    fusermount3
    pkgs.git
    pkgs.jq
    pkgs.rclone
    # cd-acceptance-diff reads and publishes the acceptance record with skopeo.
    pkgs.skopeo
  ];

  cd-pipeline = {
    # A consumer builds the flake's own package at the deployed rev and runs it.
    consumerKind = "flake-package";

    records.prefix = "europe-west1-docker.pkg.dev/ai-ci-pipeline";
    records.namespace = "proton-drive-mount";

    # The FUSE acceptance scenarios mount through /dev/fuse, which only a fuse size's job pod has.
    # 4 CPUs leave room for 8 workers (rob/runner-image#275).
    forge.runners.merge-request.acceptance = "nix-host-4cpu-8gb-fuse";
    forge.runners.main.acceptance = "nix-host-4cpu-8gb-fuse";

    frozenSuite = {
      # The scenarios mostly wait, so a wider pool shortens the suite. The width is the widest
      # one the load probe on rob/protium-drive#327 found green on the acceptance runner, for
      # both runs that use it: the plain suite, and the run with coverage that ci:acceptance
      # does on a merge request that changes production code. Coverage at 8 was not green.
      workers = 6;
      command = [ "bun" "spec/node_modules/.bin/cucumber-js" "--config" "spec/cucumber.mjs" ];
      install = "cd spec && bun install --frozen-lockfile";
      sourceMember = {
        path = "bin/proton-drive-mount";
        variable = "PDM_BINARY";
        revisionVariable = "PDM_REVISION";
      };
    };

    # Spec reach on a merge request: cd-pipeline's own script runs the frozen suite against the
    # member built with coverage and writes the LCOV that ci:acceptance:spec-reach reads.
    coverage.run = [ (lib.getExe config.cd-pipeline.coverage.scripts.javascript.cucumber-js) ];

    # cd-post-upgrade runs these after a Renovate bump whose rule in renovate.json names it: the
    # vendored SDK tag in vendor/README.md moves, and vendor/ is copied again from that tag.
    renovate.postUpgradeCommands = [ "tasks/vendor-sync.sh" ];

    verbs = {
      commit.tasks.workflows.exec = ''
        exec actionlint -config-file tasks/actionlint.yaml -- .forgejo/workflows/*.yml
      '';

      commit.tasks.typecheck.exec = ''
        set -eu
        bun install --frozen-lockfile
        exec bun x tsc --noEmit
      '';

      commit.tasks.spec-typecheck.exec = ''
        set -eu
        cd spec
        bun install --frozen-lockfile
        exec bun x tsc --noEmit -p .
      '';

      # Fails when vendor/ differs from ProtonDriveApps/sdk at the tag vendor/README.md records.
      commit.tasks.vendor-drift.exec = ''
        exec tasks/vendor-sync.sh --check
      '';

      # After typecheck: both run bun install in the root, and two installs at once into one
      # node_modules/ fail ("failed copying files from cache to destination").
      commit.tasks.unit-tests.after = [ "ci:commit:typecheck" ];
      commit.tasks.unit-tests.exec = ''
        exec tasks/unit-tests.sh
      '';

      # The nodeModules output hash must match a from-scratch bun install, not a cached output.
      commit.tasks.node-modules-hash.exec = ''
        exec tasks/node-modules-hash.sh
      '';

      # A source member publishes no bytes: the flake at a rev is what a consumer takes.
      artifact = null;

      deploy.tasks.source-member.exec = ''
        exec cd-deploy-source-member
      '';

      deploy.teardown.exec = ''
        echo "ci:deploy:teardown: a source member has no environment to tear down"
      '';

      # The stub passes and judges nothing, as cd-pipeline's own stub for an unbuilt verb does.
      non-functional-requirements.tasks.spec-reach.exec = ''
        echo "ci:non-functional-requirements:spec-reach: not implemented. cd-pipeline v1.11.0 measures spec reach through cd-pipeline.coverage.run, a substitute run script the adopter writes: it builds the member instrumented, runs the acceptance suite against it, writes LCOV and prints one verdict line per scenario. cd-pipeline ships no such script for a Bun source member whose frozen suite runs through cd-frozen-suite, so this run measures no spec reach. The task waits on continuous-delivery owning that run."
      '';
    };
  };
}
