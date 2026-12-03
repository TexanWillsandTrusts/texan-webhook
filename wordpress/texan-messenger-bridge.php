<?php
/**
 * Plugin Name: Texan Messenger Bridge
 * Description: A fixed-bot, receipt-backed Messenger drafting service.
 * Version: 1.1.1
 */
defined('ABSPATH') || exit;

function twt_msg_table() {
    global $wpdb;
    return $wpdb->prefix . 'twt_messenger_receipts';
}

function twt_msg_install() {
    global $wpdb;
    require_once ABSPATH . 'wp-admin/includes/upgrade.php';
    $table = twt_msg_table();
    $collation = $wpdb->get_charset_collate();
    dbDelta("CREATE TABLE {$table} (
        digest char(64) NOT NULL,
        state varchar(16) NOT NULL,
        created_at datetime NOT NULL,
        PRIMARY KEY  (digest),
        KEY created_at (created_at)
    ) {$collation};");
    if (!wp_next_scheduled('twt_messenger_prune')) {
        wp_schedule_event(time() + HOUR_IN_SECONDS, 'daily', 'twt_messenger_prune');
    }
}
register_activation_hook(__FILE__, 'twt_msg_install');
register_deactivation_hook(__FILE__, static function () { wp_clear_scheduled_hook('twt_messenger_prune'); });
add_action('twt_messenger_prune', static function () {
    global $wpdb;
    $table = twt_msg_table();
    // Allow one additional day beyond the maximum accepted event age.
    $wpdb->query("DELETE FROM {$table} WHERE created_at < UTC_TIMESTAMP() - INTERVAL 8 DAY");
});

function twt_msg_authorize($request) {
    if (!is_ssl() || !defined('TWT_MESSENGER_ENABLED') || TWT_MESSENGER_ENABLED !== true ||
        !defined('TWT_MESSENGER_SERVICE_TOKEN') || !is_string(TWT_MESSENGER_SERVICE_TOKEN) ||
        strlen(TWT_MESSENGER_SERVICE_TOKEN) < 43) {
        return false;
    }
    // The verified staging site's outer HTTP Basic gate uses Authorization.
    // A per-request Host header cannot select this path. Use the site's canonical home setting.
    $site_origin = untrailingslashit(home_url());
    $is_staging = hash('sha256', $site_origin) === '44897689c0a1b16a6fa42f6d5cd18b9459ee016e73cf0a1c258d96b7b975df4e';
    $header = $is_staging ? 'x-texan-messenger-authorization' : 'authorization';
    return hash_equals('Bearer ' . TWT_MESSENGER_SERVICE_TOKEN, (string) $request->get_header($header));
}

function twt_msg_bad_request() {
    return new WP_Error('messenger_invalid_request', 'Invalid request.', ['status' => 400]);
}
function twt_msg_unavailable() {
    return new WP_Error('messenger_unavailable', 'Service unavailable.', ['status' => 503]);
}
function twt_msg_input($request, $field) {
    $body = $request->get_json_params();
    if (!is_array($body) || count($body) !== 2 || !isset($body['digest'], $body[$field]) ||
        !is_string($body['digest']) || !preg_match('/^[a-f0-9]{64}$/D', $body['digest']) ||
        !is_string($body[$field])) {
        return null;
    }
    return $body;
}
function twt_msg_read_state($digest) {
    global $wpdb;
    $table = twt_msg_table();
    return $wpdb->get_var($wpdb->prepare("SELECT state FROM {$table} WHERE digest = %s", $digest));
}

// Tex AI is the site's verified AI Engine bot. No request or runtime setting may select another.
function twt_msg_bot_ready() {
    $bots = get_option('mwai_chatbots', []);
    if (!is_array($bots)) return false;
    $matches = array_filter($bots, static function ($bot) {
        return is_array($bot) && ($bot['botId'] ?? null) === 'default';
    });
    if (count($matches) !== 1) return false;
    $bot = reset($matches);
    $approved_embeddings = defined('TWT_MESSENGER_APPROVED_EMBEDDINGS_ENV')
        ? TWT_MESSENGER_APPROVED_EMBEDDINGS_ENV : '';
    return is_string($approved_embeddings)
        && ($bot['mode'] ?? null) === 'chat'
        && empty($bot['contentAware'])
        && empty($bot['functions']) && empty($bot['mcpServers'])
        && ($bot['embeddingsEnvId'] ?? '') === $approved_embeddings;
}

function twt_msg_draft($request) {
    global $wpdb, $mwai;
    $body = twt_msg_input($request, 'message');
    if (!$body || !trim($body['message']) || strlen($body['message']) > 8000) {
        return twt_msg_bad_request();
    }
    if (!twt_msg_bot_ready() || !is_object($mwai) || !is_callable([$mwai, 'simpleChatbotQuery'])) {
        return twt_msg_unavailable();
    }
    $table = twt_msg_table();
    $inserted = $wpdb->query($wpdb->prepare(
        "INSERT IGNORE INTO {$table} (digest, state, created_at) VALUES (%s, 'claimed', UTC_TIMESTAMP())",
        $body['digest']
    ));
    if ($inserted !== 1) {
        $state = $inserted === 0 ? twt_msg_read_state($body['digest']) : null;
        return in_array($state, ['sent', 'claimed', 'unconfirmed'], true) ? ['state' => $state] : twt_msg_unavailable();
    }
    try {
        // Caller cannot select the bot, model, tools, identity or conversation.
        $reply = $mwai->simpleChatbotQuery('default', $body['message'], [], true);
        if (!is_string($reply) || !trim($reply)) return twt_msg_unavailable();
        return ['state' => 'drafted', 'reply' => $reply];
    } catch (Throwable $error) {
        return twt_msg_unavailable();
    }
}

function twt_msg_finish($request) {
    global $wpdb;
    $body = twt_msg_input($request, 'state');
    if (!$body || !in_array($body['state'], ['sent', 'unconfirmed'], true)) return twt_msg_bad_request();
    $table = twt_msg_table();
    $rows = $wpdb->query($wpdb->prepare("UPDATE {$table} SET state = %s WHERE digest = %s AND state = 'claimed'", $body['state'], $body['digest']));
    if ($rows === 1 || ($rows === 0 && twt_msg_read_state($body['digest']) === $body['state'])) return ['state' => $body['state']];
    return twt_msg_unavailable();
}

add_action('rest_api_init', static function () {
    foreach (['draft' => 'twt_msg_draft', 'finish' => 'twt_msg_finish'] as $name => $callback) {
        register_rest_route('twt-messenger/v1', '/' . $name, [
            'methods' => 'POST',
            'callback' => static function ($request) use ($callback) {
                $result = $callback($request);
                if (is_wp_error($result)) return $result;
                $response = rest_ensure_response($result);
                $response->header('Cache-Control', 'no-store, private');
                return $response;
            },
            'permission_callback' => 'twt_msg_authorize',
        ]);
    }
});


// An authorized operator may confirm an observed send. No network route can clear a hold or retry.
function twt_msg_confirm_observed_send($digest) {
    global $wpdb;
    if (!is_string($digest) || !preg_match('/^[a-f0-9]{64}$/D', $digest)) return false;
    $table = twt_msg_table();
    $updated = $wpdb->query($wpdb->prepare(
        "UPDATE {$table} SET state = 'sent' WHERE digest = %s AND state IN ('claimed', 'unconfirmed')",
        $digest
    ));
    return $updated === 1 || ($updated === 0 && twt_msg_read_state($digest) === 'sent');
}

if (defined('WP_CLI') && WP_CLI) {
    WP_CLI::add_command('twt-messenger confirm-send', static function ($args, $options) {
        if (count($args) !== 1 || !isset($options['observed-in-meta'])) {
            WP_CLI::error('Supply one receipt digest and --observed-in-meta only after independently confirming delivery.');
        }
        if (!twt_msg_confirm_observed_send($args[0])) WP_CLI::error('No matching eligible receipt.');
        WP_CLI::success('Delivery confirmed. No message sent.');
    });
}
