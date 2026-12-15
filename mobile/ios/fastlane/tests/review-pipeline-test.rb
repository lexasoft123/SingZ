require 'minitest/autorun'
require 'tmpdir'

# Execute the real lane bodies with store actions replaced by recording fakes.
# No credentials, archives or network calls are used by this suite.
class ReviewPipelineHarness
  module UI
    def self.important(*) = nil
    def self.success(*) = nil
    def self.message(*) = nil
    def self.user_error!(message) = raise(message)
  end

  attr_accessor :groups, :upload_failure, :contact_failure, :open_review, :pending_release, :after_upload_release, :signing_options, :archive_options
  attr_reader :events

  def initialize
    @events = []
    @groups = []
  end

  def default_platform(*) = nil
  def platform(*) = yield
  def desc(*) = nil
  def lane(name, &block)
    self.class.define_method(name) { |options = {}| instance_exec(options, &block) }
  end
  alias private_lane lane
end

fastfile = File.expand_path('../Fastfile', __dir__)
source = File.read(fastfile)
ReviewPipelineHarness.new.instance_eval(source, fastfile)
# Fastfile helpers defined with `def` belong to the DSL receiver. Register
# the real decision helper on every harness instance, while its API calls
# below return controlled review/version state.
helper = source[/^def store_submission_blocker\n.*?^end\n/m]
ReviewPipelineHarness.class_eval(helper, fastfile, source[0...source.index(helper)].count("\n") + 1)

class ReviewPipelineHarness
  alias archive_with_real_build_flow archive
  # Override helpers after registering the real lane bodies.
  def verify_marketing_version(**) = '0.26.1'
  def ci_build_number = 30
  def api_key = :test_key
  def testflight_groups = groups
  def review_contact
    raise 'Missing contact' if contact_failure
    events << :contact_checked
    { first_name: 'Test' }
  end
  def in_progress_review_submission = open_review
  def pending_store_release = pending_release
  def refuse_if_store_submission_blocked
    events << :review_checked
    raise 'Store version blocked' if open_review || pending_release
  end
  def beta_review_info = {}
  def install_signing(**options) = (self.signing_options = options; events << :signing)
  def archive(**options) = (self.archive_options = options; events << :archive; 'test.ipa')
  def sync_release_notes(**) = nil
  def external_changelog(*) = 'Release notes'
  def upload_to_testflight(**options)
    events << [:upload, options]
    raise 'Upload failed' if upload_failure
    events << :processed unless options[:skip_waiting_for_build_processing]
    self.pending_release = after_upload_release if after_upload_release
  end
  def upload_to_app_store(**options) = events << [:submit, options]
end

class ReviewPipelineTest < Minitest::Test
  def setup = @pipeline = ReviewPipelineHarness.new

  def test_cache_warming_builds_with_readonly_appstore_signing_and_never_uploads
    @pipeline.cache_warm
    assert_equal [:signing, :archive], @pipeline.events
    assert_equal 'appstore', @pipeline.signing_options[:type]
    assert_equal 'appstore', @pipeline.archive_options[:type]
    assert_equal 30, @pipeline.archive_options[:build_number]
  end

  def submissions = @pipeline.events.select { |e| e.is_a?(Array) && e[0] == :submit }
  def uploads = @pipeline.events.select { |e| e.is_a?(Array) && e[0] == :upload }

  def test_tag_ship_waits_and_submits_same_build_without_external_group
    @pipeline.ship
    assert_equal false, uploads.first[1][:skip_waiting_for_build_processing]
    assert_equal false, uploads.first[1][:distribute_external]
    assert_equal 1, submissions.size
    assert_equal '30', submissions.first[1][:build_number]
    assert_equal '0.26.1', submissions.first[1][:app_version]
    assert_equal true, submissions.first[1][:submit_for_review]
    assert_equal true, submissions.first[1][:automatic_release]
    assert_operator @pipeline.events.index(:processed), :<, @pipeline.events.index(submissions.first)
    assert_operator @pipeline.events.index(:contact_checked), :<, @pipeline.events.index(:archive)
    assert_operator @pipeline.events.index(:review_checked), :<, @pipeline.events.index(:archive)
  end

  def test_tag_ship_keeps_external_testflight_distribution
    @pipeline.groups = ['External Testers']
    @pipeline.ship
    assert_equal false, uploads.first[1][:skip_waiting_for_build_processing]
    assert_equal true, uploads.first[1][:distribute_external]
    assert_equal ['External Testers'], uploads.first[1][:groups]
    assert_equal 1, submissions.size
    assert_equal 1, @pipeline.events.count(:archive)
  end


  def test_tag_ship_uploads_during_app_store_review_without_touching_submission
    @pipeline.open_review = Struct.new(:state, :app_store_version_for_review).new('WAITING_FOR_REVIEW', nil)
    @pipeline.groups = ['External Testers']
    @pipeline.contact_failure = true
    @pipeline.ship
    assert_equal 1, uploads.size
    assert_equal false, uploads.first[1][:skip_waiting_for_build_processing]
    assert_equal true, uploads.first[1][:distribute_external]
    assert_empty submissions
    refute_includes @pipeline.events, :review_checked
    refute_includes @pipeline.events, :contact_checked
  end

  def test_tag_ship_uploads_internal_build_during_review
    @pipeline.open_review = Struct.new(:state, :app_store_version_for_review).new('IN_REVIEW', nil)
    @pipeline.ship
    assert_equal 1, uploads.size
    assert_equal false, uploads.first[1][:distribute_external]
    assert_empty submissions
  end

  def test_tag_ship_preserves_an_approved_version_waiting_for_release
    @pipeline.pending_release = Struct.new(:version_string, :app_store_state).new('0.26.0', 'PENDING_DEVELOPER_RELEASE')
    @pipeline.groups = ['External Testers']
    @pipeline.contact_failure = true
    @pipeline.ship
    assert_equal 1, uploads.size
    assert_equal true, uploads.first[1][:distribute_external]
    assert_empty submissions
    refute_includes @pipeline.events, :contact_checked
  end

  def test_store_release_state_is_rechecked_after_processing
    @pipeline.after_upload_release = Struct.new(:version_string, :app_store_state).new('0.26.0', 'PENDING_DEVELOPER_RELEASE')
    @pipeline.ship
    assert_equal 1, uploads.size
    assert_includes @pipeline.events, :processed
    assert_empty submissions
  end

  def test_manual_submission_refuses_a_version_waiting_for_release
    @pipeline.pending_release = Struct.new(:version_string, :app_store_state).new('0.26.0', 'PENDING_DEVELOPER_RELEASE')
    assert_raises(RuntimeError) { @pipeline.submit(build: 30) }
    assert_empty uploads
    assert_empty submissions
  end

  def test_manual_store_submission_still_refuses_an_open_review
    @pipeline.open_review = Object.new
    assert_raises(RuntimeError) { @pipeline.submit(build: 30) }
    assert_empty submissions
    assert_empty uploads
  end

  def test_all_store_submission_lanes_release_automatically_after_approval
    [:ship, :release, :submit].each do |name|
      @pipeline = ReviewPipelineHarness.new
      @pipeline.public_send(name)
      assert_equal 1, submissions.size, "#{name} must submit one build"
      assert_equal true, submissions.first[1][:automatic_release],
        "#{name} must release after approval"
    end
  end

  def test_manual_beta_remains_upload_only
    @pipeline.beta
    assert_equal true, uploads.first[1][:skip_waiting_for_build_processing]
    assert_empty submissions
  end

  def test_failed_upload_never_submits_for_review
    @pipeline.upload_failure = true
    assert_raises(RuntimeError) { @pipeline.ship }
    assert_empty submissions
  end

  def test_missing_review_contact_fails_before_build_or_upload
    @pipeline.contact_failure = true
    assert_raises(RuntimeError) { @pipeline.ship }
    refute_includes @pipeline.events, :archive
    assert_empty uploads
    assert_empty submissions
  end

  def with_stub(object, name, replacement)
    original = object.method(name)
    object.define_singleton_method(name) do |*args, &block|
      replacement.respond_to?(:call) ? replacement.call(*args, &block) : replacement
    end
    yield
  ensure
    object.define_singleton_method(name, original)
  end

  def test_real_archive_returns_the_exported_ipa_across_cache_paths
    Dir.mktmpdir('singz-archive-return-') do |temporary|
      ipa = File.join(temporary, 'SingZ.ipa')
      File.write(ipa, 'fake exported application')
      repo_root = File.expand_path('../../../..', __dir__)
      archived_app = SingzIncrementalArchive.app(File.join(repo_root, 'build-ios/SingZ-native.xcarchive'))
      keys = %w[GITHUB_ACTIONS sigh_io.s-dev.singz_appstore_profile-name]
      previous = keys.to_h { |key| [key, ENV[key]] }
      ENV['GITHUB_ACTIONS'] = 'true'
      ENV[keys.last] = 'test profile'
      begin
        [:cold, :cached, :cached_export_failure, :cache_publish_failure].each do |mode|
          builds = []
          published = []
          refreshed = []
          verified = []
          @pipeline.define_singleton_method(:build_app) do |**options|
            builds << options
            raise 'cached export failed' if mode == :cached_export_failure && options[:skip_build_archive]
            ipa
          end
          prepare = ->(*) { nil }
          fingerprint = ->(*) { 'native-inputs' }
          copy_cached = ->(*) { [:cached, :cached_export_failure].include?(mode) }
          refresh = ->(*args) { refreshed << args }
          publish = ->(*args) do
            published << args
            raise 'cache is unavailable' if mode == :cache_publish_failure
            [:cache_receipt] # Must never become the lane's IPA return value.
          end
          with_number = ->(*_args, &block) { block.call }
          # The optional-feature proof (verify-torrent-build.cjs) opens a real
          # .app / .ipa, which this suite never builds. Its content rules have
          # their own tests (tests/unit/torrent-build-flag.test.ts); here the
          # lane's wiring is what matters, so record which artifact each call
          # is handed instead of running the proof against placeholder files.
          verify = ->(repo, artifact, type) { verified << [repo, artifact, type] }
          with_stub(SingzIncrementalArchive, :prepare_release_dependencies, prepare) do
            with_stub(SingzIncrementalArchive, :fingerprint, fingerprint) do
              with_stub(SingzIncrementalArchive, :copy_cached, copy_cached) do
                with_stub(SingzIncrementalArchive, :refresh, refresh) do
                  with_stub(SingzIncrementalArchive, :publish, publish) do
                    with_stub(SingzIncrementalArchive, :receipt, File.join(temporary, 'cache-receipt')) do
                      with_stub(SingzAppBuildNumber, :with_number, with_number) do
                        with_stub(SingzTorrentBuild, :verify!, verify) do
                          result = @pipeline.archive_with_real_build_flow(build_number: 31)
                          assert_instance_of String, result, mode.to_s
                          assert_equal ipa, result, mode.to_s
                        end
                      end
                    end
                  end
                end
              end
            end
          end
          assert_equal(mode == :cached_export_failure ? 2 : 1, builds.size, mode.to_s)
          assert_equal([:cached, :cached_export_failure].include?(mode),
                       builds.first[:skip_build_archive] == true, mode.to_s)
          assert_equal(mode == :cached ? 0 : 1, published.size, mode.to_s)
          assert_equal([:cached, :cached_export_failure].include?(mode) ? 1 : 0,
                       refreshed.size, mode.to_s)
          refute builds.last[:skip_build_archive] if mode == :cached_export_failure
          # Every path proves the archived app (the cached copy before it is
          # re-exported, the fresh one after gym) and, last, the exported IPA
          # that is about to be uploaded. A failed cached export proves the
          # app twice: once for the cache it then abandons, once for the rebuild.
          expected = [archived_app] * (mode == :cached_export_failure ? 2 : 1) + [ipa]
          assert_equal expected, verified.map { |_, artifact, _| artifact }, mode.to_s
          assert_equal [[repo_root, 'appstore']], verified.map { |repo, _, type| [repo, type] }.uniq, mode.to_s
        end
      ensure
        previous.each { |key, value| value ? ENV[key] = value : ENV.delete(key) }
      end
    end
  end
end
