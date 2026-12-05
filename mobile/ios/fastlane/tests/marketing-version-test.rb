require 'minitest/autorun'
require 'fileutils'
require 'json'
require 'tmpdir'

# The real verify_marketing_version and the real lane bodies, run against
# fixture package.json / project.pbxproj files. The repo's own versions are
# never read, so this suite means the same on a plain release and on a test
# pre-release checkout. No credentials, archives or network calls are used.
class MarketingVersionHarness
  UserError = Class.new(StandardError)

  module UI
    @notes = []
    class << self
      attr_reader :notes
      def important(message) = @notes << message
      def success(*) = nil
      def message(*) = nil
      def user_error!(message) = raise(UserError, message)
    end
  end

  attr_reader :events

  def initialize = @events = []
  def default_platform(*) = nil
  def platform(*) = yield
  def desc(*) = nil
  def lane(name, &block)
    self.class.define_method(name) { |options = {}| instance_exec(options, &block) }
  end
  alias private_lane lane

  # Any Apple call, signing step, archive or upload the Fastfile reaches for is
  # recorded instead of run. A refused lane must leave this list empty.
  def method_missing(name, *, **) = (events << name; nil)
end

FASTFILE = File.expand_path('../Fastfile', __dir__)
SOURCE = File.read(FASTFILE)
LANES_UNDER_TEST = %i[cache_warm validate ship beta release submit beta_external beta_info metadata adhoc].freeze

harness_methods = MarketingVersionHarness.instance_methods(false)
MarketingVersionHarness.new.instance_eval(SOURCE, FASTFILE)
# Lanes the Fastfile registers for its own use (archive, install_signing, ...)
# become recorders; only the lanes under test keep their real bodies.
(MarketingVersionHarness.instance_methods(false) - harness_methods - LANES_UNDER_TEST).each do |name|
  MarketingVersionHarness.define_method(name) { |*, **| events << name; nil }
end

VERIFY = SOURCE[/^def verify_marketing_version\b.*?^end\n/m]
VERIFY_LINE = SOURCE[0...SOURCE.index(VERIFY)].count("\n") + 1

class MarketingVersionTest < Minitest::Test
  PRERELEASE = '0.27.0-test1'.freeze

  def setup
    @dir = Dir.mktmpdir('singz-marketing-version-')
    MarketingVersionHarness::UI.notes.clear
  end

  def teardown = FileUtils.remove_entry(@dir)

  # One harness instance whose REPO_ROOT / IOS_DIR are a fixture checkout.
  # `marketing` is the MARKETING_VERSION of each build configuration.
  def pipeline(package:, marketing:)
    marketing = [marketing] unless marketing.is_a?(Array)
    File.write(File.join(@dir, 'package.json'), JSON.generate('name' => 'singz', 'version' => package))
    project = File.join(@dir, 'SingZPlayer.xcodeproj')
    FileUtils.mkdir_p(project)
    File.write(File.join(project, 'project.pbxproj'),
               marketing.map { |v| "\t\t\t\tMARKETING_VERSION = #{v};\n" }.join)
    klass = Class.new(MarketingVersionHarness)
    klass.const_set(:REPO_ROOT, @dir)
    klass.const_set(:IOS_DIR, @dir)
    klass.class_eval(VERIFY, FASTFILE, VERIFY_LINE)
    klass.new
  end

  def refusal(&block) = assert_raises(MarketingVersionHarness::UserError, &block).message

  # --- the decision itself --------------------------------------------------

  def test_plain_version_with_an_exact_match_passes
    [{}, { allow_prerelease: true }].each do |options|
      assert_equal '0.26.1', pipeline(package: '0.26.1', marketing: '0.26.1').verify_marketing_version(**options)
    end
  end

  def test_plain_version_that_does_not_match_fails
    [{}, { allow_prerelease: true }].each do |options|
      message = refusal { pipeline(package: '0.26.1', marketing: '0.26.0').verify_marketing_version(**options) }
      assert_match(/MARKETING_VERSION is 0\.26\.0 but package\.json is 0\.26\.1/, message)
    end
  end

  def test_a_plain_version_never_matches_by_prefix
    # 0.26.1 is not a "prefix" of anything: only a hyphenated package.json
    # earns the prefix rule.
    message = refusal { pipeline(package: '0.26.10', marketing: '0.26.1').verify_marketing_version(allow_prerelease: true) }
    assert_match(/MARKETING_VERSION is 0\.26\.1 but package\.json is 0\.26\.10/, message)
  end

  def test_test_prerelease_with_the_matching_prefix_passes_for_a_caller_that_ships_nothing
    version = pipeline(package: PRERELEASE, marketing: '0.27.0').verify_marketing_version(allow_prerelease: true)
    # What callers get back is three integers, never the hyphenated string.
    assert_equal '0.27.0', version
    refute_includes version, '-'
    assert_equal 1, MarketingVersionHarness::UI.notes.size
    assert_includes MarketingVersionHarness::UI.notes.first, PRERELEASE
    assert_includes MarketingVersionHarness::UI.notes.first, '0.27.0'
  end

  def test_prerelease_suffix_shapes_all_reduce_to_their_prefix
    %w[0.27.0-rc.1 0.19.1-mic5 1.0.0-alpha-2].each do |package|
      prefix = package[/\A\d+\.\d+\.\d+/]
      assert_equal prefix, pipeline(package: package, marketing: prefix).verify_marketing_version(allow_prerelease: true)
    end
  end

  def test_test_prerelease_with_a_different_prefix_fails
    {
      '0.26.7' => /MARKETING_VERSION is 0\.26\.7 but package\.json is 0\.27\.0-test1 \(expected its prefix 0\.27\.0\)/,
      '0.27.1' => /MARKETING_VERSION is 0\.27\.1 but package\.json is 0\.27\.0-test1 \(expected its prefix 0\.27\.0\)/,
      # the hyphenated string cannot even be read as a MARKETING_VERSION by the scan
      '0.27.0-test1' => /no MARKETING_VERSION/
    }.each do |marketing, expected|
      message = refusal { pipeline(package: PRERELEASE, marketing: marketing).verify_marketing_version(allow_prerelease: true) }
      assert_match(expected, message, marketing)
    end
    assert_empty MarketingVersionHarness::UI.notes
  end

  # The prerelease shape is anchored at both ends: a stray prefix or suffix is
  # a malformed version to be refused, not a prerelease to be trimmed.
  def test_malformed_versions_are_not_treated_as_prereleases
    ['v0.27.0-test1', '1.0.0.0.27.0-x', '0.27.0-te st', "0.27.0-test1\n"].each do |package|
      message = refusal { pipeline(package: package, marketing: '0.27.0').verify_marketing_version(allow_prerelease: true) }
      assert_match(/MARKETING_VERSION is 0\.27\.0 but package\.json is/, message, package.inspect)
      refute_match(/expected its prefix/, message, package.inspect)
    end
  end

  def test_a_version_missing_its_patch_is_not_a_prerelease_prefix
    message = refusal { pipeline(package: '0.27-test1', marketing: '0.27').verify_marketing_version(allow_prerelease: true) }
    assert_match(/MARKETING_VERSION is 0\.27 but package\.json is 0\.27-test1/, message)
  end

  def test_test_prerelease_is_refused_by_default_even_when_the_prefix_matches
    message = refusal { pipeline(package: PRERELEASE, marketing: '0.27.0').verify_marketing_version }
    assert_includes message, PRERELEASE
    assert_match(/test pre-release.*cannot ship/, message)
  end

  def test_every_build_configuration_must_agree_and_exist
    assert_match(/multiple MARKETING_VERSIONs/,
                 refusal { pipeline(package: PRERELEASE, marketing: %w[0.27.0 0.26.5]).verify_marketing_version(allow_prerelease: true) })
    assert_match(/no MARKETING_VERSION/,
                 refusal { pipeline(package: '0.26.1', marketing: []).verify_marketing_version })
  end

  # --- the lanes ------------------------------------------------------------

  def test_validate_and_cache_warm_accept_a_test_prerelease
    {
      cache_warm: %i[install_signing archive],
      validate: %i[install_signing]
    }.each do |lane, reached|
      harness = pipeline(package: PRERELEASE, marketing: '0.27.0')
      harness.public_send(lane)
      reached.each { |name| assert_includes harness.events, name, "#{lane} must carry on to #{name}" }
      assert_empty harness.events & %i[upload_to_testflight upload_to_app_store submit_build], lane.to_s
    end
  end

  def test_validate_and_cache_warm_still_refuse_a_wrong_prefix
    %i[cache_warm validate].each do |lane|
      harness = pipeline(package: PRERELEASE, marketing: '0.26.7')
      refusal { harness.public_send(lane) }
      assert_empty harness.events, lane.to_s
    end
  end

  def test_cache_warm_still_passes_a_plain_matching_version
    harness = pipeline(package: '0.26.1', marketing: '0.26.1')
    harness.cache_warm
    assert_includes harness.events, :archive
  end

  # Every other lane builds, labels or pushes something to Apple or a tester,
  # so a test pre-release stops it at the first line: no signing, no Apple API
  # call, no archive. For `ship` that is the point of the order — it used to
  # reach api_key and store_submission_blocker before `beta` looked at the
  # version.
  def test_every_other_lane_refuses_a_test_prerelease_before_doing_anything
    (LANES_UNDER_TEST - %i[cache_warm validate]).each do |lane|
      harness = pipeline(package: PRERELEASE, marketing: '0.27.0')
      message = refusal { harness.public_send(lane) }
      assert_match(/test pre-release.*cannot ship/, message, lane.to_s)
      assert_empty harness.events, "#{lane} must refuse before any other call, ran #{harness.events.inspect}"
    end
  end
end
