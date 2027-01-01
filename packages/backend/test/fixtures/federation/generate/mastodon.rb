# frozen_string_literal: true

# SPDX-License-Identifier: AGPL-3.0-only
# Mastodon の中（rails runner）で、固定の鍵・時刻と架空の利用者を使い、Engawa 宛ての要求を実際に送る。
# 署名・本文・ヘッダーは、すべて Mastodon 自身のサービスとワーカーが作る。

require 'sidekiq/testing'
require 'active_support/testing/time_helpers'
require 'net/http'
include ActiveSupport::Testing::TimeHelpers

Sidekiq::Testing.fake!

NOW = Time.utc(2027, 1, 1, 0, 0, 0)
ENGAWA = 'https://engawa.example'

# 次に届く要求に名前を付け、最初に返す状態コードを決める
def capture(id, statuses: [])
  Sidekiq::Worker.clear_all
  uri = URI("#{ENGAWA}/__case")
  uri.query = URI.encode_www_form([['id', id]] + statuses.map { |s| ['status', s] })
  Net::HTTP.start(uri.host, uri.port, use_ssl: true) { |http| http.request(Net::HTTP::Put.new(uri)) }
  result = yield
  # 配送に関わるワーカーだけを動かす（リンクの取得などは動かさない）
  10.times do
    classes = Sidekiq::Worker.jobs.map { |job| job['class'] }.uniq.grep(/\AActivityPub::.*(Distribution|Delivery)Worker\z/)
    break if classes.empty?

    classes.each { |name| name.constantize.drain }
  end
  result
end

def render(object, serializer)
  ActiveModelSerializers::SerializableResource.new(object, serializer: serializer, adapter: ActivityPub::Adapter).as_json
end

travel_to NOW

alice = Account.new(id: 110_000_000_000_000_001, username: 'alice', display_name: 'Alice', note: 'fixture user')
pem = File.read('/keys/mastodon.pem')
alice.keypairs.build(local_fragment: '#rsa-0123456789abcdef', type: :rsa, private_key: pem, public_key: File.read('/keys/mastodon.pub.pem'))
alice.save!
User.new(account: alice, email: 'alice@mastodon.example', password: SecureRandom.hex, agreement: true, confirmed_at: NOW, approved: true).save!(validate: false)

bob = Account.create!(
  username: 'bob', domain: 'engawa.example', protocol: :activitypub,
  uri: "#{ENGAWA}/users/fixturebob", url: "#{ENGAWA}/@bob",
  inbox_url: "#{ENGAWA}/users/fixturebob/inbox", shared_inbox_url: "#{ENGAWA}/inbox",
  followers_url: "#{ENGAWA}/users/fixturebob/followers", public_key: File.read('/keys/engawa.pub.pem'),
  last_webfingered_at: NOW
)
bob.follow!(alice)
bob_note = Status.create!(account: bob, text: '<p>hello</p>', uri: "#{ENGAWA}/notes/fixturenote", url: "#{ENGAWA}/notes/fixturenote", visibility: :public)

File.write('/out/actor.json', JSON.pretty_generate(render(alice, ActivityPub::ActorSerializer)))

note = capture('create-note-public') do
  PostStatusService.new.call(alice, text: "@bob@engawa.example こんにちは <b> & #fixture\n改行\n\nhttps://example.com/path?a=1&b=2", visibility: 'public', language: 'ja')
end
capture('create-note-cw') { PostStatusService.new.call(alice, text: '本文', spoiler_text: '注意', sensitive: true, visibility: 'unlisted', language: 'ja') }
capture('create-note-followers') { PostStatusService.new.call(alice, text: 'followers only', visibility: 'private', language: 'en') }
capture('create-note-reply') { PostStatusService.new.call(alice, text: '@bob@engawa.example reply', thread: bob_note, visibility: 'public', language: 'en') }
capture('create-question') do
  PostStatusService.new.call(alice, text: 'どちら？', visibility: 'public', language: 'ja', poll: { options: %w(a b), expires_in: 86_400, multiple: false })
end
capture('update-note') { UpdateStatusService.new.call(note, alice.id, text: "編集後\n本文") }
capture('follow') { FollowService.new.call(alice, bob, bypass_locked: true) }
follow = FollowRequest.find_by!(account: alice, target_account: bob)
follow.authorize!
capture('undo-follow') { UnfollowService.new.call(alice, bob) }
capture('like') { FavouriteService.new.call(alice, bob_note) }
capture('undo-like') { UnfavouriteService.new.call(alice, bob_note); UnfavouriteWorker.drain if defined?(UnfavouriteWorker) }
capture('announce') { ReblogService.new.call(alice, bob_note, visibility: 'public') }
capture('update-person') do
  UpdateAccountService.new.call(alice, { display_name: 'Alice (更新)', note: "自己紹介 #fixture\nhttps://example.com/" })
  ActivityPub::UpdateDistributionWorker.perform_async(alice.id)
end
capture('delete-note') { RemoveStatusService.new.call(note) }

# 1回目（draft-cavage）を 401 で断り、2回目（RFC 9421）を送らせる
capture('rfc9421-retry', statuses: [401, 202]) { PostStatusService.new.call(alice, text: 'double knock', visibility: 'public', language: 'en') }
capture('signed-get') { Request.new(:get, "#{ENGAWA}/notes/fixturenote?a=1").add_headers('Accept' => 'application/activity+json').on_behalf_of(alice).perform { |_| nil } }
capture('rfc9421-get', statuses: [401, 200]) { Request.new(:get, "#{ENGAWA}/notes/fixturenote?a=1").add_headers('Accept' => 'application/activity+json').on_behalf_of(alice).perform { |_| nil } }
capture('delete-person') do
  json = Class.new { include Payloadable; public :serialize_payload }.new.serialize_payload(alice, ActivityPub::DeleteActorSerializer, signer: alice, always_sign: true).to_json
  ActivityPub::DeliveryWorker.perform_async(json, alice.id, bob.preferred_inbox_url)
end
puts 'done'
